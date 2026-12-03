/*
 * osdfont — draws the Betaflight OSD (MSP DisplayPort) with the user's font instead of DJI's.
 *
 * The UI loads a Betaflight OSD font lazily, when a Betaflight OSD first appears:
 * EwLoadResource(descriptor) -> ResourcesBitmap__Init -> EwLoadBitmap(variant). The HD font
 * (MxDisplayPortBFHDFont) is a 576x540 sheet and the Auto font (MxDisplayPortBFAutoFont) a
 * 704x660 one, each a 16x10 grid of glyph cells (36x54 / 44x66), cell = Betaflight character
 * code (tgf.h).
 *
 * Writing into the bitmap EwLoadBitmap returns does not last: its pixels live in EW's surface
 * cache, which discards idle surfaces of compressed resources and decodes them again. So this
 * mod returns a bitmap of its own instead: while one of the two font descriptors is loading on
 * this thread, the EwLoadBitmap hook makes an RGBA bitmap with EwCreateBitmap, writes the
 * uploaded sheet into it and returns it without calling the real EwLoadBitmap. A created bitmap
 * has no resource behind it, so it is never discarded; the caller frees it later with
 * EwFreeBitmap as it would the stock one. (Validated on the goggles: docs/safety.md.)
 *
 * The sheets are uploaded in the app (data slots font_hd / font_auto, .tgf files, see tgf.h),
 * read and checked once in tg_mod_init and kept in memory; the hook does no I/O. A missing or
 * invalid file, or any EW call failing, leaves that font stock.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "tg.h"
#include "tgf.h"

TG_MOD("osdfont");

#define LOG_PER_FONT 4     /* "replaced" lines per font; the UI may free and reload a font */

/* EW API, as core.display uses it (display.c) */
typedef struct { int x, y; } XPoint;
typedef struct { int x1, y1, x2, y2; } XRect;
#define EW_FMT_RGBA 0
typedef void *(*create_fn)(int fmt, XPoint size, XPoint delay, int frames);
typedef void (*free_fn)(void *bmp);
typedef void *(*lock_fn)(void *bmp, int frame, XRect area, int rd, int wr);
typedef void (*unlock_fn)(void *lock);

static const tg_host *H;           /* everything below up to g_ready is set before g_ready */
static const void *g_desc[TGF_SLOT_COUNT];
static unsigned char *g_px[TGF_SLOT_COUNT];   /* prepared BGRA sheet, or NULL: that font stays stock */
static create_fn g_create;
static free_fn g_free;
static lock_fn g_lock;
static unlock_fn g_unlock;
static pid_t g_pid;                /* dji_glasses' pid; a forked child sees another */
static int g_ready;                /* release/acquire: everything above is valid */
static unsigned g_count[TGF_SLOT_COUNT];

/* "inside a font load" marker. Not __thread: at API 28 that is emulated TLS (malloc +
 * pthread_once on first use, inside the hook). A (tid, slot+1) pair is enough: EW runs on one
 * thread, and the tid check rejects any other. */
static pid_t g_mark_tid;
static int g_mark_slot;            /* slot + 1; 0 = none */

typedef void *(*load_res_fn)(const void *res, const void *cls);
typedef void *(*load_bmp_fn)(const void *res);
static load_res_fn g_real_res;
static load_bmp_fn g_real_bmp;

#define LD(p) __atomic_load_n((p), __ATOMIC_RELAXED)
#define ST(p, v) __atomic_store_n((p), (v), __ATOMIC_RELAXED)

/* Lazy resolution: children of dji_glasses inherit LD_PRELOAD and never run init. */
static load_res_fn real_res(void) {
    load_res_fn r = LD(&g_real_res);
    if (!r) { r = (load_res_fn)dlsym(RTLD_NEXT, "EwLoadResource"); ST(&g_real_res, r); }
    return r;
}
static load_bmp_fn real_bmp(void) {
    load_bmp_fn r = LD(&g_real_bmp);
    if (!r) { r = (load_bmp_fn)dlsym(RTLD_NEXT, "EwLoadBitmap"); ST(&g_real_bmp, r); }
    return r;
}

static int active(void) { return __atomic_load_n(&g_ready, __ATOMIC_ACQUIRE) && getpid() == g_pid; }

/* ---- the replacement (UI thread, inside EwLoadBitmap) ------------------------------------ */

/* A new bitmap holding slot s's sheet, or NULL (nothing left behind) when any step fails. */
static void *make(int s) {
    int w = TGF_SLOTS[s].w, h = TGF_SLOTS[s].h;
    XPoint size = { w, h }, delay = { 0, 0 };
    void *nb = g_create(EW_FMT_RGBA, size, delay, 1);
    if (!nb) { TG_LOG(H, TG_WARN, "%s: EwCreateBitmap failed; stock font", TGF_SLOTS[s].file); return NULL; }
    XRect area = { 0, 0, w, h };
    unsigned char *lk = g_lock(nb, 0, area, 0, 1);
    if (!lk) {
        TG_LOG(H, TG_WARN, "%s: EwLockBitmap refused; stock font", TGF_SLOTS[s].file);
        g_free(nb);
        return NULL;
    }
    unsigned char *px = *(unsigned char **)lk;   /* lock: +0 pixels, +8 pitch_x, +12 pitch_y */
    int pitch_x = *(int *)(lk + 8), pitch_y = *(int *)(lk + 12);
    int r = px ? tgf_blit(px, pitch_x, pitch_y, g_px[s], w, h) : -1;
    g_unlock(lk);
    if (r < 0) {
        TG_LOG(H, TG_WARN, "%s: unexpected bitmap lock (px=%p pitch_x=%d pitch_y=%d); stock font",
               TGF_SLOTS[s].file, (void *)px, pitch_x, pitch_y);
        g_free(nb);
        return NULL;
    }
    unsigned n = __atomic_add_fetch(&g_count[s], 1, __ATOMIC_RELAXED);
    if (n <= LOG_PER_FONT)
        TG_LOG(H, TG_INFO, "%s: replaced with %s (%dx%d)%s", TGF_SLOTS[s].desc, TGF_SLOTS[s].file, w, h,
               n == LOG_PER_FONT ? "; not logged again" : "");
    return nb;
}

/* ---- hooks -------------------------------------------------------------------------------- */

__attribute__((visibility("default"))) void *EwLoadResource(const void *aRes, const void *aClass) {
    load_res_fn real = real_res();
    if (!real) return NULL;                       /* cannot pass through; the EW runtime is missing */
    if (!active() || !aRes) return real(aRes, aClass);
    int s = -1;
    for (int i = 0; i < TGF_SLOT_COUNT; i++) if (aRes == g_desc[i] && g_px[i]) s = i;
    if (s < 0) return real(aRes, aClass);

    pid_t prev_tid = LD(&g_mark_tid);             /* save/restore: nesting stays correct */
    int prev_slot = LD(&g_mark_slot);
    ST(&g_mark_slot, s + 1);
    ST(&g_mark_tid, gettid());
    void *obj = real(aRes, aClass);
    ST(&g_mark_tid, prev_tid);
    ST(&g_mark_slot, prev_slot);
    return obj;
}

__attribute__((visibility("default"))) void *EwLoadBitmap(const void *aRes) {
    load_bmp_fn real = real_bmp();
    if (!real) return NULL;
    if (!active() || LD(&g_mark_tid) != gettid()) return real(aRes);
    int s = LD(&g_mark_slot) - 1;
    if (s < 0 || s >= TGF_SLOT_COUNT || !g_px[s]) return real(aRes);
    ST(&g_mark_slot, 0);                          /* one bitmap per font load: only the first is ours */
    void *nb = make(s);
    return nb ? nb : real(aRes);
}

/* ---- init --------------------------------------------------------------------------------- */

static int read_full(int fd, unsigned char *p, size_t n) {
    while (n) {
        ssize_t r = read(fd, p, n);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return -1;
        p += r;
        n -= (size_t)r;
    }
    return 0;
}

/* Read and check slot s's file from the data folder `dir` into g_px[s]; logs why not. */
static void load(int s, const char *dir) {
    const char *file = TGF_SLOTS[s].file;
    int w = TGF_SLOTS[s].w, h = TGF_SLOTS[s].h;
    char path[320];
    snprintf(path, sizeof path, "%s/%s", dir, file);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        if (errno == ENOENT) TG_LOG(H, TG_INFO, "%s: not uploaded; %s stays stock", file, TGF_SLOTS[s].desc);
        else TG_LOG(H, TG_WARN, "%s: cannot open (%s); stock font", file, strerror(errno));
        return;
    }
    unsigned char hdr[TGF_HEADER];
    struct stat st;
    uint32_t flags = 0;
    int e = fstat(fd, &st) < 0 || read_full(fd, hdr, sizeof hdr) < 0 ? TGF_E_SHORT
          : tgf_check_header(hdr, sizeof hdr, w, h, &flags);
    if (!e && (st.st_size < 0 || (size_t)st.st_size != tgf_file_size(w, h))) e = TGF_E_LENGTH;
    if (e) {
        TG_LOG(H, TG_WARN, "%s: %s (need TGF1, %dx%d, 16x10, %zu bytes); stock font", file, tgf_strerror(e), w,
               h, tgf_file_size(w, h));
        close(fd);
        return;
    }
    size_t n = (size_t)w * (size_t)h * 4;
    unsigned char *px = malloc(n);
    if (!px || read_full(fd, px, n) < 0) {
        TG_LOG(H, TG_WARN, "%s: %s; stock font", file, px ? "read failed" : "out of memory");
        free(px);
        close(fd);
        return;
    }
    close(fd);
    tgf_prepare(px, (size_t)w * (size_t)h, flags);
    g_px[s] = px;
    TG_LOG(H, TG_INFO, "%s: loaded (%s alpha) for %s", file, flags & TGF_FLAG_PREMULTIPLIED ? "premultiplied" : "straight",
           TGF_SLOTS[s].desc);
}

__attribute__((visibility("default"))) int tg_mod_init(const tg_host *host) {
    H = host;
    char v[8] = "";
    int vl = H->cfg_get(NULL, "enabled", v, sizeof v);
    if (vl > 0 && v[0] == '0') { TG_LOG(H, TG_INFO, "off; stock fonts"); return 0; }

    char dir[256];
    if (H->path(TG_PATH_KIND_DATA, NULL, dir, sizeof dir) < 0) {
        TG_LOG(H, TG_WARN, "no data folder; stock fonts");
        return 0;
    }
    g_create = (create_fn)dlsym(RTLD_DEFAULT, "EwCreateBitmap");
    g_free = (free_fn)dlsym(RTLD_DEFAULT, "EwFreeBitmap");
    g_lock = (lock_fn)dlsym(RTLD_DEFAULT, "EwLockBitmap");
    g_unlock = (unlock_fn)dlsym(RTLD_DEFAULT, "EwUnlockBitmap");
    if (!g_create || !g_free || !g_lock || !g_unlock || !real_res() || !real_bmp()) {
        TG_LOG(H, TG_WARN, "EW bitmap functions missing in this firmware; stock fonts");
        return 0;
    }
    int any = 0;
    for (int s = 0; s < TGF_SLOT_COUNT; s++) {
        g_desc[s] = dlsym(RTLD_DEFAULT, TGF_SLOTS[s].desc);
        if (!g_desc[s]) { TG_LOG(H, TG_WARN, "%s missing in this firmware; stays stock", TGF_SLOTS[s].desc); continue; }
        load(s, dir);
        any |= g_px[s] != NULL;
    }
    if (!any) return 0;                           /* nothing to replace: the hooks only pass through */
    g_pid = getpid();
    __atomic_store_n(&g_ready, 1, __ATOMIC_RELEASE);
    return 0;
}
