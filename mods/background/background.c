#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

/*
 * background — the home screen background: one of the shipped pictures (JPEG files in
 * assets/), the user's own, or DJI's.
 *
 * The stock UI loads its idle-screen background from
 * /system/etc/extern_bitmap/background_disconnect.jpg once, when it starts
 * (DuBackground::BackgroundImage). The image loader opens it on its own worker
 * thread and decodes it in hardware. This mod interposes open/openat and
 * serves instead (/system stays untouched):
 *   picture=<preset>       the shipped assets/<slug>.jpg (choice.h)
 *   picture=My picture     data/background/background_disconnect.jpg (uploaded by the app)
 *   picture=DJI picture    nothing: the stock file
 * DJI's screensaver pictures (screenprotector_*.jpg) are left alone: the
 * screensaver changes pages while the goggles are worn but idle, which a fixed
 * picture would defeat.
 *
 * Live: the home image shows a singleton bitmap object
 * (ZV902ResourcesBackgroundExternBitmap, what ZV902Resources_GetBackgroundExternalBitmap
 * returns). Its Reload (DuBitmapExternBitmap_Reload) posts a new load request for the same
 * name; when the image loader is done, the bitmap is swapped and the image repaints. The
 * loader's change notice (tg_mod_changed) brings a new choice or a new uploaded picture, and
 * core.display runs the Reload on the UI thread (Embedded Wizard is not thread-safe). `stat`
 * of the stock path is redirected too: the image loader's cache key includes the file's
 * size and time, so it changes with the picture served.
 *
 * Presets are plain files shipped with the mod, so nothing is drawn or cached on the goggles
 * (version 4.1 drew them into data/background/gen-*.jpg; init removes those leftovers). If a
 * shipped file is missing, DJI's picture is shown.
 *
 * Based on natartos' hook_bitmap (see NOTICE). SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <dirent.h>
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <semaphore.h>
#include <time.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#include <dlfcn.h>

#include "choice.h"
#include "tg.h"
#include "tg_sym.h"
#include "tg_background_contract.h"

TG_MOD("background");

/* the file the stock UI reads for the home background: per platform (contract.json) */
#define PICTURE TG_STOCK_PICTURE
/* the uploaded picture in the data folder: mod.json data.image.file, the same on every platform */
#define MINE "background_disconnect.jpg"

#define VIDEO_PROBE_PRIMARY "/mnt/media_rw/sdcard0/DCIM/100MEDIA/wallpaper.mp4"
#define VIDEO_PROBE_LEGACY "/mnt/media_rw/sdcard0/DCIM/100MEDIA/background.mp4"

static const tg_host *H;
static char g_dir[256], g_conf[256], g_files[256];
static int g_ready;                  /* tg_mod_init ran: only then is anything redirected */

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;        /* the settings below */
static int g_choice;                 /* what is shown: decided at init and on every change notice */
static long long g_stamp;            /* the uploaded picture's identity when g_choice was decided */

static const char *const SOURCES[] = { "/system/etc/extern_bitmap/", "/etc/extern_bitmap/" };

/* live refresh (resolved at init; NULL when this firmware's UI lacks them) */
typedef void *(*get_bitmap_fn)(void *self);
typedef void (*reload_fn)(void *bitmap);
static get_bitmap_fn g_get_bitmap;
static reload_fn g_reload;
static const tg_display_api *g_display;

/* X1: chained interposition of the UI root callback. core.display is loaded
 * before Background and resolves this symbol with RTLD_NEXT. We forward once
 * to DJI's original implementation, which preflight resolves from this DSO. */
typedef int (*root_needs_update_fn)(void *root);
static root_needs_update_fn g_real_root_needs_update;
static void *g_x1_root;
static unsigned long g_x1_root_calls;
static void *g_expected_background_vmt;

static void x1_root_symbol_preflight(void) {
    (void)dlerror();
    void *next = dlsym(RTLD_NEXT, "CoreRoot__DoesNeedUpdate");
    const char *err = dlerror();
    if (!next) {
        TG_LOG(H, TG_WARN, "X1 preflight: RTLD_NEXT CoreRoot__DoesNeedUpdate unavailable: %s",
               err ? err : "symbol not found");
        return;
    }
    __atomic_store_n(&g_real_root_needs_update, (root_needs_update_fn)next, __ATOMIC_RELEASE);
    Dl_info info;
    memset(&info, 0, sizeof info);
    if (dladdr(next, &info)) {
        TG_LOG(H, TG_INFO, "X1 preflight: next CoreRoot__DoesNeedUpdate=%p owner=%s symbol=%s",
               next, info.dli_fname ? info.dli_fname : "?",
               info.dli_sname ? info.dli_sname : "?");
    } else {
        TG_LOG(H, TG_INFO, "X1 preflight: next CoreRoot__DoesNeedUpdate=%p (dladdr unavailable)", next);
    }
}

/* Exported so core.display's RTLD_NEXT lookup reaches us. Keep this hook tiny:
 * capture the root, count calls, and forward exactly once to DJI. */
__attribute__((visibility("default"))) int CoreRoot__DoesNeedUpdate(void *root) {
    root_needs_update_fn real = __atomic_load_n(&g_real_root_needs_update, __ATOMIC_ACQUIRE);
    if (!real) {
        real = (root_needs_update_fn)dlsym(RTLD_NEXT, "CoreRoot__DoesNeedUpdate");
        if (real) __atomic_store_n(&g_real_root_needs_update, real, __ATOMIC_RELEASE);
    }
    __atomic_store_n(&g_x1_root, root, __ATOMIC_RELEASE);
    unsigned long calls = __atomic_add_fetch(&g_x1_root_calls, 1, __ATOMIC_RELAXED);
    if (!real) {
        if (calls == 1 && H)
            TG_LOG(H, TG_ERROR, "X1 hook: original CoreRoot__DoesNeedUpdate unavailable");
        return 0;
    }
    int result = real(root);
    if (calls == 1 && H)
        TG_LOG(H, TG_INFO, "X1 hook active: root=%p original=%p", root, (void *)real);
    return result;
}

static const char *choice_name(int c) {
    return c == BG_STOCK ? "DJI's" : c == BG_MINE ? "mine" : BG_PRESETS[c].name;
}

/* Is `key` in the config file itself, not just a default? (Settings from mod 2.x had no
 * `picture`; remove with bg_decide's 2.x branch.) */
static int stored(const char *key) {
    FILE *f = fopen(g_conf, "re");
    if (!f) return 0;
    char line[256];
    size_t kl = strlen(key);
    int found = 0;
    while (!found && fgets(line, sizeof line, f)) found = !strncmp(line, key, kl) && line[kl] == '=';
    fclose(f);
    return found;
}

/* What to show for the settings and files as they are now. */
static int decide(void) {
    char mine[320], pic[64], en[8];
    snprintf(mine, sizeof mine, "%s/%s", g_dir, MINE);
    int have = access(mine, R_OK) == 0;
    int hp = stored("picture") && H->cfg_get(NULL, "picture", pic, sizeof pic) >= 0;
    int he = H->cfg_get(NULL, "enabled", en, sizeof en) >= 0;
    return bg_decide(hp ? pic : NULL, he ? en : NULL, have);
}

static int current(void) {
    pthread_mutex_lock(&g_mu);
    int c = g_choice;
    pthread_mutex_unlock(&g_mu);
    return c;
}

/* remove what version 4.1 drew into the data folder */
static void remove_drawn(void) {
    DIR *d = opendir(g_dir);
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d))) {
        if (strncmp(e->d_name, "gen-", 4)) continue;
        char p[320];
        snprintf(p, sizeof p, "%s/%s", g_dir, e->d_name);
        unlink(p);
    }
    closedir(d);
}

/* a preset's shipped file in out; 0 when it is there */
static int preset_path(int preset, char *out, size_t n) {
    bg_preset_path(preset, g_files, out, n);
    return access(out, R_OK) == 0 ? 0 : -1;
}

static void log_choice(int c) {
    TG_LOG(H, TG_INFO, "background %s", choice_name(c));
}

/* Read-only media probe for the user-managed SD-card wallpaper. Prefer the
 * new wallpaper.mp4 name; keep background.mp4 as a compatibility fallback.
 * The native player streams the file and the duration parser reads only MP4
 * box headers, never the video payload. */
static void video_file_probe(void) {
    const char *paths[] = { VIDEO_PROBE_PRIMARY, VIDEO_PROBE_LEGACY };
    for (unsigned i = 0; i < sizeof paths / sizeof paths[0]; i++) {
        int fd = (int)syscall(__NR_openat, AT_FDCWD, paths[i],
                              O_RDONLY | O_CLOEXEC | O_NOFOLLOW, 0);
        if (fd < 0) continue;
        struct stat st;
        unsigned char header[12] = {0};
        ssize_t n = fstat(fd, &st) == 0 ? pread(fd, header, sizeof header, 0) : -1;
        int e = errno;
        close(fd);
        if (n >= 8 && memcmp(header + 4, "ftyp", 4) == 0 && S_ISREG(st.st_mode) && st.st_size > 0) {
            TG_LOG(H, TG_INFO, "SD wallpaper candidate: path=%s size=%lld bytes; MP4 ftyp confirmed",
                   paths[i], (long long)st.st_size);
            return;
        }
        TG_LOG(H, TG_WARN, "SD wallpaper candidate invalid: path=%s bytes=%ld errno=%d (%s)",
               paths[i], (long)n, e, strerror(e));
    }
    TG_LOG(H, TG_INFO, "no valid SD-card MP4 wallpaper found; static background remains active");
}

/* 1 and the replacement path in out, when `path` should be redirected */
static int redirect(const char *path, char *out, size_t n) {
    if (!__atomic_load_n(&g_ready, __ATOMIC_ACQUIRE) || !path || path[0] != '/') return 0;
    for (size_t i = 0; i < sizeof SOURCES / sizeof SOURCES[0]; i++) {
        size_t l = strlen(SOURCES[i]);
        if (strncmp(path, SOURCES[i], l)) continue;
        if (strcmp(path + l, PICTURE)) return 0;
        int pick = current();
        if (pick == BG_STOCK) return 0;
        if (pick == BG_MINE) {
            snprintf(out, n, "%s/%s", g_dir, MINE);
            return access(out, R_OK) == 0;
        }
        return preset_path(pick, out, n) == 0;
    }
    return 0;
}

/* the image loader's cache key: report the file that open() will serve */
__attribute__((visibility("default"))) int stat(const char *path, struct stat *st) {
    char alt[320];
    if (redirect(path, alt, sizeof alt)) path = alt;
    return (int)syscall(__NR_newfstatat, AT_FDCWD, path, st, 0);
}

__attribute__((visibility("default"))) int stat64(const char *path, struct stat64 *st) {
    return stat(path, (struct stat *)st);
}

static int mode_arg(int flags, va_list ap) {
    return (flags & O_CREAT) ? va_arg(ap, int) : 0;
}

static int do_openat(int dirfd, const char *path, int flags, int mode) {
    char alt[320];
    if (redirect(path, alt, sizeof alt)) path = alt;
    return (int)syscall(__NR_openat, dirfd, path, flags, mode);
}

__attribute__((visibility("default"))) int open(const char *path, int flags, ...) {
    va_list ap;
    va_start(ap, flags);
    int mode = mode_arg(flags, ap);
    va_end(ap);
    return do_openat(AT_FDCWD, path, flags, mode);
}

__attribute__((visibility("default"))) int open64(const char *path, int flags, ...) {
    va_list ap;
    va_start(ap, flags);
    int mode = mode_arg(flags, ap);
    va_end(ap);
    return do_openat(AT_FDCWD, path, flags | O_LARGEFILE, mode);
}

/* The image loader uses openat(); relative paths keep their dirfd. */
__attribute__((visibility("default"))) int openat(int dirfd, const char *path, int flags, ...) {
    va_list ap;
    va_start(ap, flags);
    int mode = mode_arg(flags, ap);
    va_end(ap);
    return do_openat(dirfd, path, flags, mode);
}

__attribute__((visibility("default"))) int openat64(int dirfd, const char *path, int flags, ...) {
    va_list ap;
    va_start(ap, flags);
    int mode = mode_arg(flags, ap);
    va_end(ap);
    return do_openat(dirfd, path, flags | O_LARGEFILE, mode);
}

/* on the UI thread (core.display's ui_post) */
static void reload_on_ui(void *arg) {
    (void)arg;
    void *bmp = g_get_bitmap(NULL);     /* the getter ignores its object: an auto object */
    if (bmp) g_reload(bmp);
}

/* The uploaded picture's identity (changes when the app uploads a new one). */
static long long mine_stamp(void) {
    char mine[320];
    struct stat st;
    snprintf(mine, sizeof mine, "%s/%s", g_dir, MINE);
    if (syscall(__NR_newfstatat, AT_FDCWD, mine, &st, 0) < 0) return 0;
    return (long long)st.st_mtim.tv_sec * 1000000000LL + st.st_mtim.tv_nsec + st.st_size;
}

/* The loader's notice: new settings or a new uploaded picture. A new choice (or a new picture
 * while it is the choice) is shown through the bitmap's Reload, on the UI thread. */
__attribute__((visibility("default"))) void tg_mod_changed(int what) {
    (void)what;
    if (!__atomic_load_n(&g_ready, __ATOMIC_ACQUIRE)) return;
    int c = decide();
    long long s = mine_stamp();
    pthread_mutex_lock(&g_mu);
    int same = c == g_choice && !(c == BG_MINE && s != g_stamp);
    g_choice = c;
    g_stamp = s;
    pthread_mutex_unlock(&g_mu);
    if (same) return;
    log_choice(c);
    if (!g_reload || !g_display || g_display->ui_post(reload_on_ui, NULL) < 0)
        TG_LOG(H, TG_WARN, "background: cannot refresh the picture now; it shows after the next UI start");
}


/* ---- P0: inspect and minimally lock DJI's live background bitmap -------- */
#define P0_BITMAP_PTR_OFFSET        0x28U
#define P0_PACKED_FRAME_SIZE_OFFSET 0x38U
#define P0_LOADED_OFFSET            0x54U

typedef struct { int x1, y1, x2, y2; } p0_xrect;
typedef struct {
    void *pixel1;
    int pitch1x;
    int pitch1y;
    void *pixel2;
    int pitch2x;
    int pitch2y;
} p0_xbitmap_lock;
typedef p0_xbitmap_lock *(*p0_lock_bitmap_fn)(void *bitmap, int frame, p0_xrect area, int read, int write);
typedef void (*p0_unlock_bitmap_fn)(void *lock);
static p0_lock_bitmap_fn g_p0_lock_bitmap;
static p0_unlock_bitmap_fn g_p0_unlock_bitmap;
typedef void (*p0_invalidate_fn)(void *group, p0_xrect area);
static p0_invalidate_fn g_p0_invalidate;



static uint64_t wallpaper_clock_ns(clockid_t id) {
    struct timespec ts;
    if (clock_gettime(id, &ts) < 0) return 0;
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static void wallpaper_sleep_ms(unsigned int ms) {
    struct timespec req = { (time_t)(ms / 1000U), (long)(ms % 1000U) * 1000000L };
    while (nanosleep(&req, &req) < 0 && errno == EINTR) {}
}

static int wallpaper_post_retry(void (*fn)(void *), unsigned int attempts) {
    for (unsigned int i = 0; i < attempts; i++) {
        if (!g_display || !g_display->ui_post) return -1;
        if (g_display->ui_post(fn, NULL) == 0) return 0;
        wallpaper_sleep_ms(50U);
    }
    return -1;
}

static int wallpaper_live_bitmap(void **obj_out, void **bitmap_out, void **root_out) {
    void *obj, *vmt = NULL, *bitmap = NULL, *root;
    uint64_t packed = 0;
    uint8_t loaded = 0;
    uint32_t width, height;

    if (!g_get_bitmap || !g_expected_background_vmt) return -1;
    obj = g_get_bitmap(NULL);
    if (!obj || ((uintptr_t)obj & (sizeof(void *) - 1U))) return -1;
    memcpy(&vmt, obj, sizeof vmt);
    if (vmt != g_expected_background_vmt) return -1;
    memcpy(&bitmap, (const char *)obj + P0_BITMAP_PTR_OFFSET, sizeof bitmap);
    memcpy(&packed, (const char *)obj + P0_PACKED_FRAME_SIZE_OFFSET, sizeof packed);
    memcpy(&loaded, (const char *)obj + P0_LOADED_OFFSET, sizeof loaded);
    width = (uint32_t)packed;
    height = (uint32_t)(packed >> 32);
    root = __atomic_load_n(&g_x1_root, __ATOMIC_ACQUIRE);
    if (!bitmap || !loaded || width != 1920U || height != 1080U || !root) return -1;
    if (!g_p0_lock_bitmap || !g_p0_unlock_bitmap || !g_p0_invalidate) return -1;
    if (g_display && g_display->gui_hidden && g_display->gui_hidden()) return -1;
    *obj_out = obj;
    *bitmap_out = bitmap;
    *root_out = root;
    return 0;
}

/* Native MP4 wallpaper: existing DJI player only; no second decoder. */
#include "wallpaper.inc"

__attribute__((visibility("default"))) int tg_mod_init(const tg_host *host) {
    H = host;
    if (H->path(TG_PATH_KIND_DATA, NULL, g_dir, sizeof g_dir) < 0) return -1;
    if (H->path(TG_PATH_KIND_CONFIG, NULL, g_conf, sizeof g_conf) < 0) return -1;
    if (H->path(TG_PATH_KIND_FILES, NULL, g_files, sizeof g_files) < 0) return -1;
    remove_drawn();
    g_choice = decide();
    g_stamp = mine_stamp();
    log_choice(g_choice);
/* tg_sym also finds RTLD_LOCAL libraries (the N3's UI library); on the Goggles 3
 * it answers through dlsym first, as before. */
g_get_bitmap = (get_bitmap_fn)tg_sym(TG_LIVE_GET_BITMAP);
g_reload = (reload_fn)tg_sym(TG_LIVE_RELOAD);

g_expected_background_vmt = dlsym(RTLD_DEFAULT, "__vmt_DuBitmapExternBitmap");
g_p0_lock_bitmap = (p0_lock_bitmap_fn)dlsym(RTLD_DEFAULT, "EwLockBitmap");
g_p0_unlock_bitmap = (p0_unlock_bitmap_fn)dlsym(RTLD_DEFAULT, "EwUnlockBitmap");
g_p0_invalidate = (p0_invalidate_fn)dlsym(RTLD_DEFAULT, "CoreGroup__InvalidateArea");
    if (!g_get_bitmap) g_reload = NULL;
    g_display = H->service_get(TG_SERVICE_DISPLAY, 2);
    x1_root_symbol_preflight();
    if (!g_reload || !g_display)
        TG_LOG(H, TG_WARN, "background: no live refresh here (%s); a new choice shows after the next UI start",
               g_reload ? "no ui_post" : "bitmap symbols missing");
    video_file_probe();
    __atomic_store_n(&g_ready, 1, __ATOMIC_RELEASE);
    if (g_reload && g_display && g_p0_lock_bitmap && g_p0_unlock_bitmap && g_p0_invalidate)
        native_init();
    else
        TG_LOG(H, TG_WARN, "MP4 wallpaper not started: bitmap restore or display APIs unavailable");
    return 0;
}
