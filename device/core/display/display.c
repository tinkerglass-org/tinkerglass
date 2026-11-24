/*
 * core.display — display services inside dji_glasses (based on natartos' overlay, see NOTICE).
 *
 *  - Atomic detour of duss_hal_display_push_frame: counts the GUI's frames
 *    (health check) and learns the GUI plane and display handle.
 *  - GUI-hide lease: an app (e.g. the PC display) holds flock(LOCK_EX) on
 *    run/display/gui_hide; while the lock is held the GUI plane gets global
 *    alpha 0, so the app's own plane below shows. The lock disappears with the
 *    app (also when it crashes) and the stock blending comes back. Only the
 *    plane's owner may change its blending, so this must run in dji_glasses.
 *  - EVIOCGRAB is refused for dji_glasses, so apps can grab the buttons where
 *    the policy lets them (permissive sessions).
 *  - Key filter: while an app holds the GUI-hide lease, the UI's own reads of
 *    the input devices lose the button presses (keyfilter.h), so the hidden
 *    UI can't navigate behind the app. Needed under enforcing, where apps may
 *    not EVIOCGRAB.
 *  - Screenshot on request: write a scale (1, 2 or 4; empty = 1) to
 *    run/display/screencap.req, the GUI's scanout buffer appears as
 *    run/display/screencap.bgra (BGRA, 1920x1080 / scale, box-filtered).
 *  - ui_post: runs a module's function on the UI thread. EwProcessSignals,
 *    which the UI's main loop (EwGuiRun in libew_gls) calls once per round
 *    through the PLT, is interposed; queued functions run after it.
 *  - Popups (tg_ui's popup mode, e.g. the settings): an app holds
 *    flock(LOCK_EX) on run/display/popup.lock and draws into the shared file
 *    run/display/popup (header + premultiplied BGRA). The UI itself shows it:
 *    a group with an image view, added to the UI's root group (the root is
 *    what the main loop passes to CoreRoot__DoesNeedUpdate) and raised to the
 *    top; the image's bitmap gets every new frame.
 *    The GUI stays visible around it; the buttons are kept from
 *    the UI as with the GUI-hide lease. The view goes when the lock does.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <linux/major.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#include <time.h>
#include <unistd.h>

#include "tg.h"
#include "keyfilter.h"

TG_MOD("core.display");

#define FRAME_SIZE ((long)TG_SCREEN_W * TG_SCREEN_H * 4)
#define MAX_FRAMEBUFFERS 4

static const tg_host *H;
static char g_hide[256], g_hidden[256], g_req[256], g_cap[256];

typedef int (*push_frame_fn)(void *, int, void *);
static push_frame_fn g_real_push_frame;
static volatile unsigned long g_frames;
static void *volatile g_gui_handle;
static volatile int g_gui_plane = -1;
static void *volatile g_gui_last;   /* frame descriptor the GUI pushed last (screenshots) */
static volatile int g_hidden_now;
static volatile int g_popup_now;     /* an app's popup is shown (keys kept from the UI) */
static volatile int g_active;        /* tg_mod_init ran: this is the modded dji_glasses */

/* ---- atomic entry detour (proven on hardware, see git history) ------------
 * push_frame is a small leaf whose first instruction is position independent.
 * Only that one aligned 4-byte word is replaced by `B <veneer>`, once; a
 * concurrent render thread can never see a torn instruction.
 *   veneer:    LDR X16,[PC,#8]; BR X16; .quad hook
 *   call-orig: <orig insn0>; LDR X16,[PC,#8]; BR X16; .quad target+4      */

static void flush_icache(void *addr, long size) {
#if defined(__aarch64__)
    __builtin___clear_cache((char *)addr, (char *)addr + size);
#else
    (void)addr; (void)size;
#endif
}

#define STUB_RANGE 0x7000000L   /* B reaches ±128 MB; keep a margin */

/* One page at `hint` (the kernel takes the hint when that range is free), or
 * NULL when it landed out of branch range of `near`. */
static void *try_stub(unsigned long hint, unsigned long near) {
    void *p = mmap((void *)(hint & ~0xFFFUL), 0x1000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (p == MAP_FAILED) return NULL;
    long off = (long)((unsigned long)p - near);
    if (off > -STUB_RANGE && off < STUB_RANGE) return p;
    munmap(p, 0x1000);
    return NULL;
}

static void *map_stub_near(unsigned long near) {
    static const long deltas[] = { -0x200000L, 0x200000L, -0x2000000L, 0x2000000L, -0x6000000L, 0x6000000L };
    for (int i = 0; i < 6; i++) {
        void *p = try_stub(near + (unsigned long)deltas[i], near);
        if (p) return p;
    }
    /* the guesses were taken (address layout differs per start): use a free
     * gap between two mappings, the part of it nearest to `near` */
    FILE *f = fopen("/proc/self/maps", "re");
    if (!f) return NULL;
    unsigned long hints[16];
    int nh = 0;
    unsigned long prev = 0x10000;
    char line[512];
    while (nh < 16 && fgets(line, sizeof line, f)) {
        unsigned long start, end;
        if (sscanf(line, "%lx-%lx", &start, &end) != 2) continue;
        if (start >= prev + 0x3000) {        /* a free gap, one guard page each side */
            unsigned long lo = prev + 0x1000, hi = start - 0x2000;
            unsigned long hint = near < lo ? lo : near > hi ? hi : near;
            long off = (long)(hint - near);
            if (off > -STUB_RANGE && off < STUB_RANGE) hints[nh++] = hint;
        }
        if (end > prev) prev = end;
    }
    fclose(f);                             /* map only after reading: maps changes */
    for (int i = 0; i < nh; i++) {
        void *p = try_stub(hints[i], near);
        if (p) return p;
    }
    return NULL;
}

static push_frame_fn install_detour(void *target, void *hook) {
    unsigned int *t = target;
    unsigned int insn0 = t[0];
    void *stub = map_stub_near((unsigned long)target);
    if (!stub) { TG_LOG(H, TG_WARN, "detour: no stub page in range"); return NULL; }
    unsigned int *s = stub;
    int i = 0;
    push_frame_fn call_orig = (push_frame_fn)(void *)&s[i];
    s[i++] = insn0;
    s[i++] = 0x58000050;                       /* ldr x16,[pc,#8] */
    s[i++] = 0xD61F0200;                       /* br  x16         */
    *(unsigned long *)&s[i] = (unsigned long)target + 4; i += 2;
    unsigned int *veneer = &s[i];
    s[i++] = 0x58000050;
    s[i++] = 0xD61F0200;
    *(unsigned long *)&s[i] = (unsigned long)hook; i += 2;
    mprotect(stub, 0x1000, PROT_READ | PROT_EXEC);
    flush_icache(stub, i * 4);

    long off = (long)((unsigned long)veneer - (unsigned long)target);
    if (off <= -0x8000000L || off >= 0x8000000L) { TG_LOG(H, TG_WARN, "detour: veneer out of range"); munmap(stub, 0x1000); return NULL; }
    unsigned int b = 0x14000000u | ((unsigned int)(off >> 2) & 0x03FFFFFFu);
    unsigned long page = (unsigned long)target & ~0xFFFUL;
    if (mprotect((void *)page, 0x2000, PROT_READ | PROT_WRITE | PROT_EXEC) < 0) {
        TG_LOG(H, TG_WARN, "detour: mprotect failed: %s", strerror(errno));
        return NULL;
    }
    __atomic_store_n(t, b, __ATOMIC_RELEASE);
    flush_icache(target, 4);
    return call_orig;
}

/* Exported: LD_PRELOAD interposition catches calls that go through the PLT;
 * the detour catches the rest. */
__attribute__((visibility("default")))
int duss_hal_display_push_frame(void *handle, int plane, void *frame) {
    __atomic_fetch_add(&g_frames, 1, __ATOMIC_RELAXED);
    if (g_gui_plane < 0 && plane >= 0 && plane < 8) {
        g_gui_handle = handle;
        g_gui_plane = plane;
    }
    if (plane == g_gui_plane) __atomic_store_n(&g_gui_last, frame, __ATOMIC_RELAXED);
    if (!g_real_push_frame)   /* preloaded into a process where we were never initialised */
        g_real_push_frame = (push_frame_fn)dlsym(RTLD_NEXT, "duss_hal_display_push_frame");
    return g_real_push_frame ? g_real_push_frame(handle, plane, frame) : 0;
}

/* ---- EVIOCGRAB block ------------------------------------------------------ */

__attribute__((visibility("default")))
int ioctl(int fd, int request, ...) {
    va_list ap;
    va_start(ap, request);
    unsigned long arg = va_arg(ap, unsigned long);
    va_end(ap);
    /* only in the initialised dji_glasses: its children may inherit LD_PRELOAD */
    if ((unsigned int)request == (unsigned int)EVIOCGRAB && __atomic_load_n(&g_active, __ATOMIC_RELAXED)) return 0;
    return (int)syscall(__NR_ioctl, fd, request, arg);
}

/* ---- key filter (keyfilter.h) ---------------------------------------------
 * read() and __read_chk() of the whole process come through here (fortified
 * callers use the latter; libewplatform_unity.so imports both). Inactive (one
 * load) in processes where tg_mod_init never ran: dji_glasses' children may
 * inherit LD_PRELOAD. In dji_glasses only reads that return whole input_event
 * records from an evdev node are looked at. */
static kf_state g_kf;
static unsigned long g_kf_dropped;   /* button events kept from the UI, logged per app */
static const unsigned g_kf_codes[] = {
    TG_KEY_BACK_CODE, TG_KEY_OK_CODE, TG_KEY_UP_CODE, TG_KEY_DOWN_CODE, TG_KEY_LEFT_CODE, TG_KEY_RIGHT_CODE,
};

static int is_evdev(int fd) {
    struct stat st;
    return fstat(fd, &st) == 0 && S_ISCHR(st.st_mode) && major(st.st_rdev) == INPUT_MAJOR &&
           minor(st.st_rdev) >= 64;   /* event0.. ; mice/js have lower minors */
}

static ssize_t ui_read(int fd, void *buf, size_t count) {
    for (;;) {
        ssize_t r = (ssize_t)syscall(__NR_read, fd, buf, count);
        if (r <= 0 || !__atomic_load_n(&g_active, __ATOMIC_RELAXED) ||
            (size_t)r % sizeof(struct input_event) || !is_evdev(fd))
            return r;
        size_t in = (size_t)r / sizeof(struct input_event);
        size_t n = kf_filter(&g_kf, (struct input_event *)buf, in,
                             __atomic_load_n(&g_hidden_now, __ATOMIC_RELAXED) || __atomic_load_n(&g_popup_now, __ATOMIC_RELAXED),
                             g_kf_codes, (int)(sizeof g_kf_codes / sizeof g_kf_codes[0]));
        if (n < in) __atomic_fetch_add(&g_kf_dropped, in - n, __ATOMIC_RELAXED);
        if (n) return (ssize_t)(n * sizeof(struct input_event));
        /* only filtered keys: a non-blocking reader is told "nothing yet", a
         * blocking one waits for the next events */
        int fl = fcntl(fd, F_GETFL);
        if (fl < 0 || (fl & O_NONBLOCK)) { errno = EAGAIN; return -1; }
    }
}

__attribute__((visibility("default")))
ssize_t read(int fd, void *buf, size_t count) { return ui_read(fd, buf, count); }

__attribute__((visibility("default")))
ssize_t __read_chk(int fd, void *buf, size_t count, size_t buf_size) {
    if (count > buf_size) abort();           /* what bionic's own check does */
    return ui_read(fd, buf, count);
}

/* ---- GUI-hide lease ------------------------------------------------------- */

typedef struct __attribute__((packed)) {
    unsigned char enable, glb_alpha_en, pre_blend, pad0;
    unsigned int glb_alpha_val;
    unsigned char alg, order, pad1[2];
    unsigned int pos;
    int hoffset, voffset;
} gui_blend_t;
typedef int (*blending_set_fn)(void *disp, signed char plane, void *cfg);

/* 1 while an app holds LOCK_EX on `path`; a stale file is removed */
static int lock_held(const char *path, const char *what) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    int held = flock(fd, LOCK_SH | LOCK_NB) != 0;   /* the owner holds LOCK_EX */
    if (!held) {
        flock(fd, LOCK_UN);
        unlink(path);                                /* stale: owner is gone */
        TG_LOG(H, TG_INFO, "%s: owner gone, request removed", what);
    }
    close(fd);
    return held;
}

static int lease_held(void) { return lock_held(g_hide, "gui_hide"); }

/* ---- popups: an app's frames shown by the UI itself ------------------------ */

static int api_ui_post(void (*fn)(void *), void *arg);

typedef struct { int x, y; } XPoint;
typedef struct { int x1, y1, x2, y2; } XRect;
#define EW_FMT_RGBA 0
#define POPUP_MAGIC 0x55504754u              /* "TGPU" */
typedef struct { uint32_t magic, seq; int32_t x, y, w, h; } popup_hdr;

static char g_pop[256], g_pop_lock[256];
static void *volatile g_root;                /* the UI's root group (CoreRoot) */
static struct {
    void *(*create_bmp)(int fmt, XPoint size, XPoint delay, int frames);
    void *(*lock_bmp)(void *bmp, int frame, XRect area, int rd, int wr);
    void (*unlock_bmp)(void *lock);
    void *(*new_obj)(void *vmt, int dummy);
    void *vmt_res_bmp, *vmt_image, *vmt_group;
    void (*set_bounds)(void *view, XRect r);
    void (*set_bitmap)(void *image, void *bitmap);
    void (*add)(void *group, void *view, int order);
    void (*remove)(void *group, void *view);
    void (*invalidate)(void *group, XRect r);
} E;
static int g_ew_ok = -1;
/* UI thread only */
static void *g_pop_view, *g_pop_raw, *g_pop_group, *g_pop_parent;
static int g_pop_w, g_pop_h;
static XRect g_pop_rect;

typedef int (*needs_update_fn)(void *root);
__attribute__((visibility("default"))) int CoreRoot__DoesNeedUpdate(void *root) {
    static needs_update_fn real;
    if (!real) real = (needs_update_fn)dlsym(RTLD_NEXT, "CoreRoot__DoesNeedUpdate");
    __atomic_store_n(&g_root, root, __ATOMIC_RELAXED);
    return real ? real(root) : 0;
}

static int ew_load(void) {
    if (g_ew_ok >= 0) return g_ew_ok;
#define S(f, n) (*(void **)&E.f = dlsym(RTLD_DEFAULT, n))
    g_ew_ok = S(create_bmp, "EwCreateBitmap") && S(lock_bmp, "EwLockBitmap") && S(unlock_bmp, "EwUnlockBitmap") &&
              S(new_obj, "EwNewObjectIndirect") && S(vmt_res_bmp, "__vmt_ResourcesBitmap") &&
              S(vmt_image, "__vmt_ViewsImage") && S(set_bounds, "CoreRectView__OnSetBounds") &&
              S(set_bitmap, "ViewsImage_OnSetBitmap") && S(add, "CoreGroup__Add") &&
              S(remove, "CoreGroup__Remove") && S(invalidate, "CoreGroup__InvalidateArea") &&
              S(vmt_group, "__vmt_CoreGroup");
#undef S
    if (!g_ew_ok) TG_LOG(H, TG_WARN, "popup: UI symbols missing; popups unavailable");
    return g_ew_ok;
}

static void popup_ack(int on) {
    char p[300];
    snprintf(p, sizeof p, "%s.shown", g_pop);
    if (!on) { unlink(p); return; }
    int fd = open(p, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd >= 0) close(fd);
}

static void popup_remove(void *arg) {
    (void)arg;
    popup_ack(0);
    if (g_pop_group && g_pop_parent) E.remove(g_pop_parent, g_pop_group);
    /* the group, the view, its ResourcesBitmap and the bitmap are the UI's garbage now */
    g_pop_group = g_pop_view = g_pop_raw = NULL;
}

/* the frame's pixels into the bitmap (BGRA in memory, as the frame has them) */
static int popup_fill(void *raw, const popup_hdr *hd) {
    XRect area = { 0, 0, hd->w, hd->h };
    unsigned char *lk = E.lock_bmp(raw, 0, area, 0, 1);
    if (!lk) return -1;
    unsigned char *px = *(unsigned char **)lk;
    int pitch_x = *(int *)(lk + 8), pitch_y = *(int *)(lk + 12);
    int ok = px && pitch_x == 4 && pitch_y >= hd->w * 4;
    const unsigned char *src = (const unsigned char *)(hd + 1);
    for (int y = 0; ok && y < hd->h; y++)
        memcpy(px + (size_t)y * pitch_y, src + (size_t)y * hd->w * 4, (size_t)hd->w * 4);
    E.unlock_bmp(lk);
    return ok ? 0 : -1;
}

/* buf: a popup_hdr and its pixels, malloc'd by the worker; freed here */
static void popup_apply(void *arg) {
    popup_hdr *hd = arg;
    void *root = __atomic_load_n(&g_root, __ATOMIC_RELAXED);
    if (!root || ew_load() <= 0) { free(arg); return; }
    if (g_pop_view && (hd->w != g_pop_w || hd->h != g_pop_h)) popup_remove(NULL);
    XRect r = { hd->x, hd->y, hd->x + hd->w, hd->y + hd->h };
    if (!g_pop_view) {
        XPoint sz = { hd->w, hd->h }, dl = { 0, 0 };
        void *raw = E.create_bmp(EW_FMT_RGBA, sz, dl, 1);
        unsigned char *res = raw ? E.new_obj(E.vmt_res_bmp, 0) : NULL;
        void *view = res ? E.new_obj(E.vmt_image, 0) : NULL;
        void *group = view ? E.new_obj(E.vmt_group, 0) : NULL;
        if (!group) { TG_LOG(H, TG_WARN, "popup: no bitmap, view or group"); free(arg); return; }
        if (popup_fill(raw, hd) < 0) { TG_LOG(H, TG_WARN, "popup: bitmap not writable"); free(arg); return; }
        /* a ResourcesBitmap around the raw bitmap, as core.menu does for its icons */
        unsigned char *rb = raw;
        *(void **)(res + 40) = raw;
        *(int *)(res + 48) = *(int *)(rb + 12);
        *(int *)(res + 52) = *(int *)(rb + 20);
        memcpy(res + 56, rb + 4, 8);
        res[65] = 1;
        XRect local = { 0, 0, hd->w, hd->h };
        E.set_bounds(group, r);
        E.set_bounds(view, local);
        E.set_bitmap(view, res);
        E.add(group, view, 0);
        void *parent = root;
        E.add(parent, group, 0);
        g_pop_parent = parent;
        g_pop_group = group; g_pop_view = view; g_pop_raw = raw;
        g_pop_w = hd->w; g_pop_h = hd->h;
        TG_LOG(H, TG_INFO, "popup shown (%dx%d at %d,%d)", hd->w, hd->h, hd->x, hd->y);
        popup_ack(1);
    } else {
        popup_fill(g_pop_raw, hd);
        if (memcmp(&r, &g_pop_rect, sizeof r)) E.set_bounds(g_pop_group, r);
    }
    g_pop_rect = r;
    { void (*top)(void *, void *) = dlsym(RTLD_DEFAULT, "CoreGroup__RestackTop");
      if (top && g_pop_parent) top(g_pop_parent, g_pop_group); }
    XRect local = { 0, 0, hd->w, hd->h };
    E.invalidate(g_pop_group, local);
    free(arg);
}

/* worker: the popup lock and new frames */
static void popup_poll(void) {
    static int fd = -1;
    static popup_hdr *map;
    static size_t map_len;
    static uint32_t seen;
    int held = lock_held(g_pop_lock, "popup");
    if (held != g_popup_now) {
        __atomic_store_n(&g_popup_now, held, __ATOMIC_RELAXED);
        if (!held) {
            if (map) { munmap(map, map_len); map = NULL; }
            if (fd >= 0) { close(fd); fd = -1; }
            seen = 0;
            api_ui_post(popup_remove, NULL);
            unsigned long kept = __atomic_exchange_n(&g_kf_dropped, 0, __ATOMIC_RELAXED);
            TG_LOG(H, TG_INFO, "popup closed (%lu button events kept from the UI)", kept);
        }
    }
    if (!held) return;
    if (!map) {
        fd = open(g_pop, O_RDONLY | O_CLOEXEC);
        struct stat st;
        if (fd < 0 || fstat(fd, &st) < 0 || (size_t)st.st_size < sizeof(popup_hdr)) {
            if (fd >= 0) { close(fd); fd = -1; }
            return;
        }
        map_len = (size_t)st.st_size;
        map = mmap(NULL, map_len, PROT_READ, MAP_SHARED, fd, 0);
        if (map == MAP_FAILED) { map = NULL; close(fd); fd = -1; return; }
    }
    uint32_t seq = __atomic_load_n(&map->seq, __ATOMIC_ACQUIRE);
    if (map->magic != POPUP_MAGIC || seq == seen || !seq) return;
    popup_hdr h = *map;
    if (h.w <= 0 || h.h <= 0 || h.w > TG_SCREEN_W || h.h > TG_SCREEN_H || h.x < 0 || h.y < 0 ||
        h.x + h.w > TG_SCREEN_W || h.y + h.h > TG_SCREEN_H ||
        sizeof h + (size_t)h.w * h.h * 4 > map_len) return;
    size_t n = sizeof h + (size_t)h.w * h.h * 4;
    popup_hdr *buf = malloc(n);
    if (!buf) return;
    memcpy(buf, map, n);
    if (__atomic_load_n(&map->seq, __ATOMIC_ACQUIRE) != seq) { free(buf); return; }   /* torn: next round */
    seen = seq;
    if (api_ui_post(popup_apply, buf) < 0) { free(buf); seen = 0; }
}

/* ---- screenshot ----------------------------------------------------------- */

/* 1 if [p, p+len) lies inside one readable mapping of this process. */
static int readable(const void *p, unsigned long len) {
    unsigned long a = (unsigned long)p;
    if (a < 4096) return 0;
    FILE *f = fopen("/proc/self/maps", "re");
    if (!f) return 0;
    char line[512];
    int ok = 0;
    while (!ok && fgets(line, sizeof line, f)) {
        unsigned long start, end;
        char perms[8];
        if (sscanf(line, "%lx-%lx %7s", &start, &end, perms) == 3 && perms[0] == 'r' && a >= start && a + len <= end) ok = 1;
    }
    fclose(f);
    return ok;
}

/* Index of the framebuffer whose address appears in the first `words`
 * pointer-sized fields at p, or -1. */
static int match_fb(const void *p, int words, void *fbs[], int n, int *at) {
    if (!p || !readable(p, (unsigned long)words * sizeof(void *))) return -1;
    const unsigned long *w = p;
    for (int k = 0; k < words; k++)
        for (int i = 0; i < n; i++) {
            unsigned long s = (unsigned long)fbs[i];
            if (w[k] >= s && w[k] < s + (unsigned long)FRAME_SIZE) { *at = k * (int)sizeof(void *); return i; }
        }
    return -1;
}

static int g_logged_pick;

/* The framebuffer the GUI pushed last: its descriptor (or the memory object at
 * +0x20, as in the decoder's descriptors) holds the mapped address. Falls back
 * to the first non-empty buffer, which may be one frame old. */
static int pick_buffer(void *fbs[], int n) {
    const void *desc = __atomic_load_n(&g_gui_last, __ATOMIC_RELAXED);
    int at = -1, idx = match_fb(desc, 0x330 / (int)sizeof(void *), fbs, n, &at);
    const char *how = "descriptor";
    if (idx < 0 && desc && readable((const char *)desc + 0x20, sizeof(void *))) {
        idx = match_fb(*(void *const *)((const char *)desc + 0x20), 32, fbs, n, &at);
        how = "memory object";
    }
    if (idx >= 0) {
        if (!g_logged_pick++) TG_LOG(H, TG_INFO, "screencap: last pushed buffer found via the %s (+0x%x)", how, at);
        return idx;
    }
    if (!g_logged_pick++) {
        const unsigned long *d = desc && readable(desc, 64) ? desc : NULL;
        TG_LOG(H, TG_WARN, "screencap: pushed buffer unknown (desc %p: %lx %lx %lx %lx %lx %lx %lx %lx; fbs %p %p)",
               desc, d ? d[0] : 0, d ? d[1] : 0, d ? d[2] : 0, d ? d[3] : 0, d ? d[4] : 0, d ? d[5] : 0,
               d ? d[6] : 0, d ? d[7] : 0, fbs[0], n > 1 ? fbs[1] : NULL);
    }
    for (int i = 0; i < n; i++) {          /* fallback: the first non-empty buffer */
        const unsigned long *p = fbs[i];
        int blank = 1;
        for (int k = 0; k < 64 && blank; k++) blank = !p[k];
        if (!blank) return i;
    }
    return 0;
}

static int find_framebuffers(void *fbs[MAX_FRAMEBUFFERS]) {
    FILE *f = fopen("/proc/self/maps", "re");
    if (!f) return 0;
    char line[512];
    int n = 0;
    while (n < MAX_FRAMEBUFFERS && fgets(line, sizeof line, f)) {
        if (!strstr(line, "dmabuf")) continue;
        unsigned long start, end;
        if (sscanf(line, "%lx-%lx", &start, &end) == 2 && (long)(end - start) == FRAME_SIZE) fbs[n++] = (void *)start;
    }
    fclose(f);
    return n;
}

/* Scale from the request file: 1, 2 or 4 (anything else: 1). */
static int read_scale(void) {
    char buf[16] = "";
    int fd = open(g_req, O_RDONLY | O_CLOEXEC);
    if (fd >= 0) { ssize_t r = read(fd, buf, sizeof buf - 1); if (r > 0) buf[r] = 0; close(fd); }
    int s = atoi(buf);
    static const int ok[] = TG_LIMIT_SCREENCAP_SCALES;
    for (int i = 0; i < TG_LIMIT_SCREENCAP_SCALES_COUNT; i++) if (s == ok[i]) return s;
    return 1;
}

static int write_all(int fd, const void *p, long len) {
    long done = 0;
    while (done < len) {
        ssize_t w = write(fd, (const char *)p + done, (size_t)(len - done));
        if (w <= 0) return -1;
        done += w;
    }
    return 0;
}

/* Box-filter `scale` source rows into one output row. The scanout buffer may
 * be uncached: copy the rows with memcpy (burst reads) before averaging. */
static void downscale_row(const unsigned char *src, unsigned char *rows, unsigned char *out, int scale) {
    const int W = TG_SCREEN_W, ow = W / scale, n = scale * scale;
    memcpy(rows, src, (size_t)W * 4 * (size_t)scale);
    for (int x = 0; x < ow; x++)
        for (int c = 0; c < 4; c++) {
            unsigned sum = 0;
            for (int dy = 0; dy < scale; dy++)
                for (int dx = 0; dx < scale; dx++) sum += rows[((size_t)dy * W + (size_t)(x * scale + dx)) * 4 + (size_t)c];
            out[(size_t)x * 4 + (size_t)c] = (unsigned char)(sum / (unsigned)n);
        }
}

/* A capture that can't be honest gets a reason in screencap.bgra.err instead. */
static void screencap_refuse(const char *why) {
    char err[310];
    snprintf(err, sizeof err, "%s.err", g_cap);
    int fd = open(err, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd >= 0) { (void)!write(fd, why, strlen(why)); close(fd); }
    TG_LOG(H, TG_WARN, "screencap: %s", why);
}

static void screencap(int scale) {
    /* no GUI frame since this UI started: any buffer would be a stale picture (an
     * old screen while the display is dark) */
    if (!__atomic_load_n(&g_gui_last, __ATOMIC_RELAXED)) {
        screencap_refuse("the UI has not drawn a frame since it started (screens off, or another app holds the display)");
        return;
    }
    void *fbs[MAX_FRAMEBUFFERS];
    int n = find_framebuffers(fbs);
    if (!n) { screencap_refuse("no framebuffer"); return; }
    int idx = pick_buffer(fbs, n);
    char tmp[300];
    snprintf(tmp, sizeof tmp, "%s.tmp", g_cap);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) { TG_LOG(H, TG_WARN, "screencap: %s", strerror(errno)); return; }
    int rc = 0;
    if (scale == 1) {
        rc = write_all(fd, fbs[idx], FRAME_SIZE);
    } else {
        const int ow = TG_SCREEN_W / scale, oh = TG_SCREEN_H / scale;
        unsigned char *rows = malloc((size_t)TG_SCREEN_W * 4 * (size_t)scale);
        unsigned char *out = malloc((size_t)ow * 4);
        if (!rows || !out) rc = -1;
        for (int y = 0; !rc && y < oh; y++) {
            downscale_row((const unsigned char *)fbs[idx] + (size_t)y * scale * TG_SCREEN_W * 4, rows, out, scale);
            rc = write_all(fd, out, (long)ow * 4);
        }
        free(rows);
        free(out);
    }
    close(fd);
    /* no log line on success: the web remote asks about once a second */
    if (rc != 0 || rename(tmp, g_cap) != 0) {
        TG_LOG(H, TG_WARN, "screencap failed");
        unlink(tmp);
    }
}

/* ---- worker thread: lease + requests, every 20 ms ------------------------- */

static void *worker(void *arg) {
    (void)arg;
    struct timespec ts = { 0, 20 * 1000 * 1000 };
    blending_set_fn bset = NULL;
    unlink(g_hidden);
    for (;;) {
        nanosleep(&ts, NULL);
        popup_poll();
        /* while an app is in front (GUI hidden) it answers screenshots itself (tg_ui) */
        if (!g_hidden_now && access(g_req, F_OK) == 0) { int sc = read_scale(); unlink(g_req); screencap(sc); }

        int want = lease_held();
        if (want == g_hidden_now) continue;
        int plane = g_gui_plane;
        void *h = g_gui_handle;
        if (plane < 0 || !h) continue;          /* GUI has not pushed a frame yet */
        if (!bset) bset = (blending_set_fn)dlsym(RTLD_DEFAULT, "duss_hal_display_plane_blending_set");
        if (!bset) { TG_LOG(H, TG_ERROR, "gui_hide: no blending_set"); ts.tv_sec = 1; continue; }
        /* stock GUI blending: per-pixel alpha, gfx0 order 2, gfx1 order 1 */
        gui_blend_t b = { 1, (unsigned char)(want ? 1 : 0), 0, 0, want ? 0u : 255u, 0,
                          (unsigned char)(plane == 6 ? 1 : 2), { 0, 0 }, 0, 0, 0 };
        int r = bset(h, (signed char)plane, &b);
        if (r != 0) { TG_LOG(H, TG_WARN, "gui_hide: blending_set failed (%d)", r); continue; }
        g_hidden_now = want;
        if (want) {
            int fd = open(g_hidden, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
            if (fd >= 0) close(fd);
            TG_LOG(H, TG_INFO, "GUI plane hidden");
        } else {
            unlink(g_hidden);
            unsigned long kept = __atomic_exchange_n(&g_kf_dropped, 0, __ATOMIC_RELAXED);
            TG_LOG(H, TG_INFO, "GUI plane restored (%lu button events kept from the UI)", kept);
        }
    }
    return NULL;
}

/* ---- service -------------------------------------------------------------- */

static unsigned long api_frames(void) { return __atomic_load_n(&g_frames, __ATOMIC_RELAXED); }
static int api_gui_plane(void) { return g_gui_plane; }
static int api_gui_hidden(void) { return g_hidden_now; }
/* ---- ui_post: functions to run on the UI thread --------------------------- */

#define UI_QUEUE 16
static struct { void (*fn)(void *); void *arg; } g_uiq[UI_QUEUE];
static int g_uiq_n;
static pthread_mutex_t g_uiq_mu = PTHREAD_MUTEX_INITIALIZER;
static volatile int g_uiq_pending;

static int api_ui_post(void (*fn)(void *), void *arg) {
    if (!fn) return -1;
    pthread_mutex_lock(&g_uiq_mu);
    int ok = g_uiq_n < UI_QUEUE;
    if (ok) { g_uiq[g_uiq_n].fn = fn; g_uiq[g_uiq_n].arg = arg; g_uiq_n++; }
    pthread_mutex_unlock(&g_uiq_mu);
    if (ok) __atomic_store_n(&g_uiq_pending, 1, __ATOMIC_RELEASE);
    return ok ? 0 : -1;
}

/* the UI's main loop calls this every round; dji_glasses only (the symbol is
 * looked up in the next library, the EW runtime) */
typedef int (*process_signals_fn)(void);
__attribute__((visibility("default"))) int EwProcessSignals(void) {
    static process_signals_fn real;
    if (!real) real = (process_signals_fn)dlsym(RTLD_NEXT, "EwProcessSignals");
    int r = real ? real() : 0;
    if (__atomic_load_n(&g_uiq_pending, __ATOMIC_ACQUIRE)) {
        pthread_mutex_lock(&g_uiq_mu);
        int n = g_uiq_n;
        __typeof__(g_uiq) q;
        memcpy(q, g_uiq, sizeof q);
        g_uiq_n = 0;
        __atomic_store_n(&g_uiq_pending, 0, __ATOMIC_RELEASE);
        pthread_mutex_unlock(&g_uiq_mu);
        for (int i = 0; i < n; i++) q[i].fn(q[i].arg);
        if (n) r = 1;   /* something may have changed: let the loop update */
    }
    return r;
}

static const tg_display_api g_api = { api_frames, api_gui_plane, api_gui_hidden, api_ui_post };

__attribute__((visibility("default")))
int tg_mod_init(const tg_host *host) {
    H = host;
    char run[256];
    if (H->path(TG_PATH_KIND_RUN, NULL, run, sizeof run) < 0) return -1;
    /* contract file names are relative to run/ and start with "display/" */
    snprintf(g_hide, sizeof g_hide, "%s/%s", run, strchr(TG_FILE_GUI_HIDE, '/') + 1);
    snprintf(g_hidden, sizeof g_hidden, "%s/%s", run, strchr(TG_FILE_GUI_HIDDEN, '/') + 1);
    snprintf(g_req, sizeof g_req, "%s/%s", run, strchr(TG_FILE_SCREENCAP_REQ, '/') + 1);
    snprintf(g_cap, sizeof g_cap, "%s/%s", run, strchr(TG_FILE_SCREENCAP, '/') + 1);
    snprintf(g_pop, sizeof g_pop, "%s/%s", run, strchr(TG_FILE_POPUP, '/') + 1);
    snprintf(g_pop_lock, sizeof g_pop_lock, "%s/%s", run, strchr(TG_FILE_POPUP_LOCK, '/') + 1);

    push_frame_fn real = (push_frame_fn)dlsym(RTLD_NEXT, "duss_hal_display_push_frame");
    if (!real) {
        TG_LOG(H, TG_WARN, "push_frame not found; frame count and GUI hide unavailable");
    } else {
        push_frame_fn tramp = install_detour((void *)real, (void *)duss_hal_display_push_frame);
        g_real_push_frame = tramp ? tramp : real;
        TG_LOG(H, TG_INFO, "push_frame %s", tramp ? "detoured" : "interposed via preload only");
    }
    H->service_register(TG_SERVICE_DISPLAY, TG_DISPLAY_VERSION, &g_api);
    __atomic_store_n(&g_active, 1, __ATOMIC_RELEASE);   /* key filter: this is dji_glasses */

    pthread_t t;
    pthread_attr_t a;
    pthread_attr_init(&a);
    pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
    int r = pthread_create(&t, &a, worker, NULL);
    pthread_attr_destroy(&a);
    if (r != 0) { TG_LOG(H, TG_ERROR, "no worker thread"); return -1; }
    return 0;
}
