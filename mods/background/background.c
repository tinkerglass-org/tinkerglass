/*
 * background — the home screen background: a picture drawn on the goggles
 * (gen.c), the user's own, or DJI's.
 *
 * The stock UI loads its idle-screen background from
 * /system/etc/extern_bitmap/background_disconnect.jpg once, when it starts
 * (DuBackground::BackgroundImage). The image loader opens it on its own worker
 * thread and decodes it in hardware. This mod interposes open/openat and
 * serves instead (/system stays untouched):
 *   picture=<preset>       a picture drawn by gen.c, kept in data/background/
 *   picture=My picture     data/background/background_disconnect.jpg (uploaded by the app)
 *   picture=DJI picture    nothing: the stock file
 * DJI's screensaver pictures (screenprotector_*.jpg) are left alone: the
 * screensaver changes pages while the goggles are worn but idle, which a fixed
 * picture would defeat.
 *
 * Live: the home image shows a singleton bitmap object
 * (ZV902ResourcesBackgroundExternBitmap, what ZV902Resources_GetBackgroundExternalBitmap
 * returns). Its Reload (DuBitmapExternBitmap_Reload) posts a new load request for the same
 * name; when the image loader is done, the bitmap is swapped and the image repaints. A watcher
 * thread notices a new choice (or a new uploaded picture), draws a preset if needed, and has
 * core.display run the Reload on the UI thread (Embedded Wizard is not thread-safe). `stat`
 * of the stock path is redirected too: the image loader's cache key includes the file's
 * size and time, so it changes with the picture served.
 *
 * Drawing: a preset is drawn once and kept as gen-<slug>-<version>.jpg;
 * drawing another removes the old one. At start a low-priority thread draws
 * the chosen preset if it is missing; an open that needs it earlier waits for
 * it (on the image loader's thread). If drawing fails, DJI's picture is shown.
 *
 * Based on natartos' hook_bitmap (see NOTICE). SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <dirent.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#include <dlfcn.h>

#include "choice.h"
#include "tg.h"
#include "gen.h"

TG_MOD("background");

#define PICTURE "background_disconnect.jpg"

static const tg_host *H;
static char g_dir[256], g_conf[256];
static int g_ready;                  /* tg_mod_init ran: only then is anything redirected */

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;        /* the settings below */
static struct stat g_conf_st;
static char g_picture[64], g_enabled[8];
static int g_has_picture, g_has_enabled;

static pthread_mutex_t g_draw_mu = PTHREAD_MUTEX_INITIALIZER;   /* drawing a preset */
static unsigned g_failed;            /* presets that could not be drawn this session */

static const char *const SOURCES[] = { "/system/etc/extern_bitmap/", "/etc/extern_bitmap/" };

/* live refresh (resolved at init; NULL when this firmware's UI lacks them) */
typedef void *(*get_bitmap_fn)(void *self);
typedef void (*reload_fn)(void *bitmap);
static get_bitmap_fn g_get_bitmap;
static reload_fn g_reload;
static const tg_display_api *g_display;

static const char *choice_name(int c) {
    return c == BG_STOCK ? "DJI's" : c == BG_MINE ? "mine" : bg_preset_name(c);
}

static void read_settings(void) {
    g_has_picture = H->cfg_get(NULL, "picture", g_picture, sizeof g_picture) >= 0;
    g_has_enabled = H->cfg_get(NULL, "enabled", g_enabled, sizeof g_enabled) >= 0;
}

/* The current choice; re-reads the settings when the file changed (the
 * settings app replaces it atomically, the CLI rewrites it). */
static int current(int *changed) {
    char mine[320];
    snprintf(mine, sizeof mine, "%s/%s", g_dir, PICTURE);
    int have = access(mine, R_OK) == 0;
    pthread_mutex_lock(&g_mu);
    struct stat st;
    if (stat(g_conf, &st) < 0) memset(&st, 0, sizeof st);
    *changed = st.st_ino != g_conf_st.st_ino || st.st_size != g_conf_st.st_size ||
               st.st_mtim.tv_sec != g_conf_st.st_mtim.tv_sec || st.st_mtim.tv_nsec != g_conf_st.st_mtim.tv_nsec;
    if (*changed) {
        g_conf_st = st;
        read_settings();
    }
    int c = bg_decide(g_has_picture ? g_picture : NULL, g_has_enabled ? g_enabled : NULL, have);
    pthread_mutex_unlock(&g_mu);
    return c;
}

static long ms_since(const struct timespec *t0) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (t.tv_sec - t0->tv_sec) * 1000L + (t.tv_nsec - t0->tv_nsec) / 1000000L;
}

/* remove drawn presets other than `keep` (stale choices and versions) */
static void prune(const char *keep) {
    DIR *d = opendir(g_dir);
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d))) {
        if (strncmp(e->d_name, "gen-", 4) || !strcmp(e->d_name, keep)) continue;
        char p[320];
        snprintf(p, sizeof p, "%s/%s", g_dir, e->d_name);
        unlink(p);
    }
    closedir(d);
}

/* Draw a preset into `path` (write, sync, rename). Called with g_draw_mu held. */
static int draw(int preset, const char *path, const char *name) {
    if (g_failed & (1u << preset)) return -1;
    struct timespec t0;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    char tmp[340];
    snprintf(tmp, sizeof tmp, "%s.tmp", path);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    int r = fd < 0 ? -1 : bg_write(fd, preset, BG_W, BG_H);
    if (fd >= 0) {
        if (r == 0 && fsync(fd) < 0) r = -1;
        if (close(fd) < 0) r = -1;
    }
    if (r == 0 && rename(tmp, path) < 0) r = -1;
    if (r < 0) {
        unlink(tmp);
        g_failed |= 1u << preset;
        TG_LOG(H, TG_WARN, "could not draw %s; showing DJI's picture", bg_preset_name(preset));
        return -1;
    }
    prune(name);
    TG_LOG(H, TG_INFO, "drew %s in %ld ms", bg_preset_name(preset), ms_since(&t0));
    return 0;
}

/* the drawn preset's path in out; draws it first if needed (or waits for a draw in progress) */
static int ensure(int preset, char *out, size_t n) {
    char name[64];
    bg_cache_name(preset, name, sizeof name);
    snprintf(out, n, "%s/%s", g_dir, name);
    if (access(out, R_OK) == 0) return 0;
    pthread_mutex_lock(&g_draw_mu);
    int r = access(out, R_OK) == 0 ? 0 : draw(preset, out, name);
    pthread_mutex_unlock(&g_draw_mu);
    return r;
}

static void log_choice(int c) {
    TG_LOG(H, TG_INFO, "background %s", choice_name(c));
}

/* 1 and the replacement path in out, when `path` should be redirected */
static int redirect(const char *path, char *out, size_t n) {
    if (!__atomic_load_n(&g_ready, __ATOMIC_ACQUIRE) || !path || path[0] != '/') return 0;
    for (size_t i = 0; i < sizeof SOURCES / sizeof SOURCES[0]; i++) {
        size_t l = strlen(SOURCES[i]);
        if (strncmp(path, SOURCES[i], l)) continue;
        if (strcmp(path + l, PICTURE)) return 0;
        int changed;
        int pick = current(&changed);
        if (changed) log_choice(pick);
        if (pick == BG_STOCK) return 0;
        if (pick == BG_MINE) {
            snprintf(out, n, "%s/%s", g_dir, PICTURE);
            return access(out, R_OK) == 0;
        }
        return ensure(pick, out, n) == 0;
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
    snprintf(mine, sizeof mine, "%s/%s", g_dir, PICTURE);
    if (syscall(__NR_newfstatat, AT_FDCWD, mine, &st, 0) < 0) return 0;
    return (long long)st.st_mtim.tv_sec * 1000000000LL + st.st_mtim.tv_nsec + st.st_size;
}

/* Draws the chosen preset early (so it is usually ready when the UI asks for
 * it), then watches the choice: a new one is drawn here, off the UI thread,
 * and then shown through the bitmap's Reload. */
static void *watch(void *arg) {
    setpriority(PRIO_PROCESS, (id_t)gettid(), 10);
    char out[320];
    int shown = (int)(long)arg;
    if (shown >= 0) ensure(shown, out, sizeof out);
    long long stamp = mine_stamp();
    for (;;) {
        usleep(500 * 1000);
        int changed;
        int c = current(&changed);
        long long s = mine_stamp();
        if (c == shown && !(c == BG_MINE && s != stamp)) continue;
        log_choice(c);
        if (c >= 0) ensure(c, out, sizeof out);
        shown = c;
        stamp = s;
        if (!g_reload || !g_display || g_display->ui_post(reload_on_ui, NULL) < 0)
            TG_LOG(H, TG_WARN, "background: cannot refresh the picture now; it shows after the next UI start");
    }
    return NULL;
}

__attribute__((visibility("default"))) int tg_mod_init(const tg_host *host) {
    H = host;
    if (H->path(TG_PATH_KIND_DATA, NULL, g_dir, sizeof g_dir) < 0) return -1;
    if (H->path(TG_PATH_KIND_CONFIG, NULL, g_conf, sizeof g_conf) < 0) return -1;
    int changed;
    int p = current(&changed);
    log_choice(p);
    g_get_bitmap = (get_bitmap_fn)dlsym(RTLD_DEFAULT, "ZV902Resources_GetBackgroundExternalBitmap");
    g_reload = (reload_fn)dlsym(RTLD_DEFAULT, "DuBitmapExternBitmap_Reload");
    if (!g_get_bitmap) g_reload = NULL;
    g_display = H->service_get(TG_SERVICE_DISPLAY, 2);
    if (!g_reload || !g_display)
        TG_LOG(H, TG_WARN, "background: no live refresh here (%s); a new choice shows after the next UI start",
               g_reload ? "no ui_post" : "bitmap symbols missing");
    __atomic_store_n(&g_ready, 1, __ATOMIC_RELEASE);
    pthread_t t;
    pthread_attr_t a;
    pthread_attr_init(&a);
    pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
    if (pthread_create(&t, &a, watch, (void *)(long)p) != 0)
        TG_LOG(H, TG_WARN, "no watcher thread; a new choice shows after the next UI start");
    pthread_attr_destroy(&a);
    return 0;
}
