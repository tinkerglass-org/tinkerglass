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

TG_MOD("background");

#define PICTURE "background_disconnect.jpg"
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
static unsigned int g_p0_pending;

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
    snprintf(mine, sizeof mine, "%s/%s", g_dir, PICTURE);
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
            snprintf(out, n, "%s/%s", g_dir, PICTURE);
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
    snprintf(mine, sizeof mine, "%s/%s", g_dir, PICTURE);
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

/* ---- E0: manually triggered UI callback timing diagnostic -------------- */
#define E0_SETUP_NS       20000000000ULL
#define E0_PACED_NS       60000000000ULL
#define E0_GREEDY_NS       5000000000ULL
#define E0_PERIOD_NS          33333333ULL
#define E0_MAX_SAMPLES              4096U
#define E0_WAIT_TIMEOUT_MS          5000U

typedef struct {
    uint64_t post_ns;
    uint64_t run_ns;
    uint64_t end_ns;
    uint64_t thread_cpu_ns;
    unsigned long frames;
} e0_sample;

static e0_sample g_e0_samples[E0_MAX_SAMPLES];
static uint64_t g_e0_values[E0_MAX_SAMPLES];
static uint64_t g_e0_intervals[E0_MAX_SAMPLES];
static size_t g_e0_count;
static unsigned int g_e0_queued;
static unsigned int g_e0_missed, g_e0_failed, g_e0_overflow;
static unsigned int g_e0_pending;
static int g_e0_running;
static sem_t g_e0_done;
static int g_e0_sem_ready;
static const tg_menu_api *g_menu;

static uint64_t e0_clock_ns(clockid_t id) {
    struct timespec ts;
    if (clock_gettime(id, &ts) < 0) return 0;
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static void e0_sleep_until(uint64_t deadline_ns) {
    struct timespec ts;
    ts.tv_sec = (time_t)(deadline_ns / 1000000000ULL);
    ts.tv_nsec = (long)(deadline_ns % 1000000000ULL);
    int r;
    do { r = clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &ts, NULL); }
    while (r == EINTR);
}

static void e0_ui_callback(void *arg) {
    size_t i = (size_t)(uintptr_t)arg;
    if (i < E0_MAX_SAMPLES) {
        e0_sample *s = &g_e0_samples[i];
        s->run_ns = e0_clock_ns(CLOCK_MONOTONIC);
        s->thread_cpu_ns = e0_clock_ns(CLOCK_THREAD_CPUTIME_ID);
        s->frames = g_display && g_display->frames ? g_display->frames() : 0;
        s->end_ns = e0_clock_ns(CLOCK_MONOTONIC);
    }
    /* Signal completion before clearing pending: a later run can safely drain old tokens. */
    if (g_e0_sem_ready) sem_post(&g_e0_done);
    __atomic_store_n(&g_e0_pending, 0U, __ATOMIC_RELEASE);
}

/* 0 = queued, 1 = another callback is outstanding, -1 = submission/space failure. */
static int e0_submit(uint64_t post_ns) {
    unsigned int expected = 0;
    if (g_e0_count >= E0_MAX_SAMPLES) {
        g_e0_overflow++;
        return -1;
    }
    if (!__atomic_compare_exchange_n(&g_e0_pending, &expected, 1U, 0,
                                     __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) return 1;
    size_t i = g_e0_count++;
    memset(&g_e0_samples[i], 0, sizeof g_e0_samples[i]);
    g_e0_samples[i].post_ns = post_ns;
    g_e0_queued++;
    if (!g_display || !g_display->ui_post || g_display->ui_post(e0_ui_callback, (void *)(uintptr_t)i) < 0) {
        g_e0_queued--;
        __atomic_store_n(&g_e0_pending, 0U, __ATOMIC_RELEASE);
        g_e0_failed++;
        return -1;
    }
    return 0;
}

/* Consume exactly one completion token per successfully queued callback. */
static int e0_wait_completions(unsigned int count, unsigned int timeout_ms) {
    uint64_t until = e0_clock_ns(CLOCK_MONOTONIC) + (uint64_t)timeout_ms * 1000000ULL;
    while (count) {
        struct timespec ts;
        if (clock_gettime(CLOCK_REALTIME, &ts) < 0) return 0;
        ts.tv_nsec += 100000000L;
        if (ts.tv_nsec >= 1000000000L) { ts.tv_sec++; ts.tv_nsec -= 1000000000L; }
        if (sem_timedwait(&g_e0_done, &ts) == 0) {
            count--;
        } else if (errno != EINTR && errno != ETIMEDOUT) {
            return 0;
        }
        if (e0_clock_ns(CLOCK_MONOTONIC) >= until && count) return 0;
    }
    /* The callback signals just before clearing pending. Wait for that final atomic store. */
    while (__atomic_load_n(&g_e0_pending, __ATOMIC_ACQUIRE)) {
        if (e0_clock_ns(CLOCK_MONOTONIC) >= until) return 0;
        struct timespec pause = { 0, 100000L };
        nanosleep(&pause, NULL);
    }
    return 1;
}

static void e0_drain_completions(void) {
    while (sem_trywait(&g_e0_done) == 0) {}
}

static int e0_u64_cmp(const void *a, const void *b) {
    uint64_t x = *(const uint64_t *)a, y = *(const uint64_t *)b;
    return x < y ? -1 : x > y ? 1 : 0;
}

static uint64_t e0_percentile(const uint64_t *v, size_t n, unsigned int p) {
    if (!n) return 0;
    return v[((n - 1U) * p) / 100U];
}

static void e0_reset_phase(void) {
    g_e0_count = 0;
    g_e0_queued = 0;
    g_e0_missed = 0;
    g_e0_failed = 0;
    g_e0_overflow = 0;
}

static void e0_report(const char *name, uint64_t wall_ns, uint64_t process_cpu_start,
                      uint64_t process_cpu_end) {
    size_t n = 0, ni = 0;
    uint64_t prev_run = 0, first_run = 0, first_cpu = 0, last_cpu = 0;
    unsigned long first_frames = 0, last_frames = 0;
    uint64_t duration_sum = 0, duration_max = 0;

    for (size_t i = 0; i < g_e0_count; i++) {
        const e0_sample *s = &g_e0_samples[i];
        if (!s->run_ns || s->run_ns < s->post_ns || s->end_ns < s->run_ns) continue;
        g_e0_values[n++] = s->run_ns - s->post_ns;
        uint64_t d = s->end_ns - s->run_ns;
        duration_sum += d;
        if (d > duration_max) duration_max = d;
        if (!first_run) {
            first_run = s->run_ns;
            first_cpu = s->thread_cpu_ns;
            first_frames = s->frames;
        }
        if (prev_run) g_e0_intervals[ni++] = s->run_ns - prev_run;
        prev_run = s->run_ns;
        last_cpu = s->thread_cpu_ns;
        last_frames = s->frames;
    }

    qsort(g_e0_values, n, sizeof g_e0_values[0], e0_u64_cmp);
    qsort(g_e0_intervals, ni, sizeof g_e0_intervals[0], e0_u64_cmp);
    double wall_s = wall_ns ? (double)wall_ns / 1.0e9 : 0.0;
    double rate = wall_s > 0.0 ? (double)n / wall_s : 0.0;
    double process_pct = wall_ns && process_cpu_end >= process_cpu_start
        ? (double)(process_cpu_end - process_cpu_start) * 100.0 / (double)wall_ns : 0.0;
    uint64_t active_ns = prev_run > first_run ? prev_run - first_run : 0;
    double ui_pct = active_ns && last_cpu >= first_cpu
        ? (double)(last_cpu - first_cpu) * 100.0 / (double)active_ns : 0.0;
    double gui_fps = active_ns && last_frames >= first_frames
        ? (double)(last_frames - first_frames) * 1.0e9 / (double)active_ns : 0.0;

    TG_LOG(H, TG_INFO, "E0 %s: callbacks=%u rate=%.2fHz missed=%u failed=%u overflow=%u",
           name, (unsigned int)n, rate, g_e0_missed, g_e0_failed, g_e0_overflow);
    TG_LOG(H, TG_INFO, "E0 %s latency_ms: p50=%.3f p95=%.3f p99=%.3f max=%.3f",
           name, (double)e0_percentile(g_e0_values, n, 50) / 1.0e6,
           (double)e0_percentile(g_e0_values, n, 95) / 1.0e6,
           (double)e0_percentile(g_e0_values, n, 99) / 1.0e6,
           n ? (double)g_e0_values[n - 1] / 1.0e6 : 0.0);
    TG_LOG(H, TG_INFO, "E0 %s interval_ms: p50=%.3f p95=%.3f p99=%.3f max=%.3f cb_avg=%.3f cb_max=%.3f",
           name, (double)e0_percentile(g_e0_intervals, ni, 50) / 1.0e6,
           (double)e0_percentile(g_e0_intervals, ni, 95) / 1.0e6,
           (double)e0_percentile(g_e0_intervals, ni, 99) / 1.0e6,
           ni ? (double)g_e0_intervals[ni - 1] / 1.0e6 : 0.0,
           n ? (double)duration_sum / (double)n / 1.0e6 : 0.0,
           (double)duration_max / 1.0e6);
    TG_LOG(H, TG_INFO, "E0 %s CPU: process=%.1f%% ui_thread=%.1f%% GUI=%.1fFPS",
           name, process_pct, ui_pct, gui_fps);
}

static void *e0_worker(void *arg) {
    (void)arg;
    TG_LOG(H, TG_INFO, "E0: return to disconnected home screen; paced test starts in 20 seconds");
    e0_sleep_until(e0_clock_ns(CLOCK_MONOTONIC) + E0_SETUP_NS);

    e0_reset_phase();
    TG_LOG(H, TG_INFO, "E0 paced: 30Hz for 60 seconds");
    uint64_t start = e0_clock_ns(CLOCK_MONOTONIC);
    uint64_t cpu_start = e0_clock_ns(CLOCK_PROCESS_CPUTIME_ID);
    uint64_t end = start + E0_PACED_NS;
    uint64_t deadline = start + E0_PERIOD_NS;
    while (deadline < end) {
        e0_sleep_until(deadline);
        uint64_t now = e0_clock_ns(CLOCK_MONOTONIC);
        if (now >= end) break;
        if (now > deadline + E0_PERIOD_NS) {
            uint64_t skip = (now - deadline) / E0_PERIOD_NS;
            g_e0_missed += (unsigned int)skip;
            deadline += skip * E0_PERIOD_NS;
            if (deadline >= end) break;
        }
        int r = e0_submit(now);
        if (r == 1) g_e0_missed++;
        deadline += E0_PERIOD_NS;
    }
    if (!e0_wait_completions(g_e0_queued, E0_WAIT_TIMEOUT_MS)) {
        TG_LOG(H, TG_WARN, "E0 paced aborted: UI callbacks did not finish within %u ms; no further tests run",
               E0_WAIT_TIMEOUT_MS);
        goto done;
    }
    e0_report("paced", e0_clock_ns(CLOCK_MONOTONIC) - start,
              cpu_start, e0_clock_ns(CLOCK_PROCESS_CPUTIME_ID));

    e0_reset_phase();
    TG_LOG(H, TG_INFO, "E0 greedy: maximum callback throughput for 5 seconds");
    start = e0_clock_ns(CLOCK_MONOTONIC);
    cpu_start = e0_clock_ns(CLOCK_PROCESS_CPUTIME_ID);
    end = start + E0_GREEDY_NS;
    while (e0_clock_ns(CLOCK_MONOTONIC) < end) {
        int r = e0_submit(e0_clock_ns(CLOCK_MONOTONIC));
        if (r == 1) {
            g_e0_missed++;
            if (!e0_wait_completions(1U, 1000U)) break;
        } else if (r < 0) {
            if (g_e0_overflow) break;
            struct timespec pause = { 0, 1000000L };
            nanosleep(&pause, NULL);
        } else if (!e0_wait_completions(1U, 1000U)) {
            TG_LOG(H, TG_WARN, "E0 greedy aborted: UI callback stalled for 1000 ms");
            goto done;
        }
    }
    e0_report("greedy", e0_clock_ns(CLOCK_MONOTONIC) - start,
              cpu_start, e0_clock_ns(CLOCK_PROCESS_CPUTIME_ID));
    TG_LOG(H, TG_INFO, "E0 complete");

done:
    __atomic_store_n(&g_e0_running, 0, __ATOMIC_RELEASE);
    return NULL;
}

static void e0_start(void *ctx) {
    (void)ctx;
    if (!g_e0_sem_ready || !g_display || !g_display->ui_post) {
        TG_LOG(H, TG_WARN, "E0 unavailable: display callback service missing");
        return;
    }
    if (__atomic_load_n(&g_e0_pending, __ATOMIC_ACQUIRE)) {
        TG_LOG(H, TG_WARN, "E0 unavailable: previous UI callback is still pending");
        return;
    }
    int expected = 0;
    if (!__atomic_compare_exchange_n(&g_e0_running, &expected, 1, 0,
                                     __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
        TG_LOG(H, TG_INFO, "E0 is already running");
        return;
    }
    if (__atomic_load_n(&g_e0_pending, __ATOMIC_ACQUIRE)) {
        __atomic_store_n(&g_e0_running, 0, __ATOMIC_RELEASE);
        TG_LOG(H, TG_WARN, "E0 unavailable: previous UI callback is still pending");
        return;
    }
    e0_drain_completions();
    pthread_attr_t attr;
    pthread_t thread;
    int r = pthread_attr_init(&attr);
    if (!r) {
        r = pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
        if (!r) r = pthread_create(&thread, &attr, e0_worker, NULL);
        pthread_attr_destroy(&attr);
    }
    if (r) {
        __atomic_store_n(&g_e0_running, 0, __ATOMIC_RELEASE);
        TG_LOG(H, TG_ERROR, "E0 could not start worker: %d", r);
    }
}

static const tg_menu_item E0_MENU_ITEM = {
    .id = "background.e0",
    .label = "E0 UI timing test",
    .subtitle = "Manual diagnostic; about 85 seconds",
    .icon_path = NULL,
    .on_select = e0_start,
    .ctx = NULL,
    .priority = 900
};

/* ---- end E0 ------------------------------------------------------------ */

/* ---- P0: inspect and minimally lock DJI's live background bitmap -------- */
#define P0_BITMAP_PTR_OFFSET        0x28U
#define P0_FRAME_DELAY_OFFSET       0x30U
#define P0_FRAME_COUNT_OFFSET       0x34U
#define P0_PACKED_FRAME_SIZE_OFFSET 0x38U
#define P0_ANIMATED_FLAG_OFFSET     0x41U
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

static void p0_probe_on_ui(void *arg) {
    (void)arg;
    void *root = __atomic_load_n(&g_x1_root, __ATOMIC_ACQUIRE);
    unsigned long root_calls = __atomic_load_n(&g_x1_root_calls, __ATOMIC_RELAXED);
    void *obj = NULL;
    void *actual_vmt = NULL;
    void *bitmap = NULL;
    uint64_t packed_frame_size = 0;
    int32_t frame_delay = 0, frame_count = 0;
    uint8_t animated = 0, loaded = 0;
    uint32_t width = 0, height = 0;

    if (!g_get_bitmap) {
        TG_LOG(H, TG_ERROR, "P0: background getter unavailable");
        goto done;
    }
    obj = g_get_bitmap(NULL);
    if (!obj) {
        TG_LOG(H, TG_ERROR, "P0: background ExternBitmap getter returned NULL");
        goto done;
    }
    if (((uintptr_t)obj & (sizeof(void *) - 1U)) != 0U) {
        TG_LOG(H, TG_ERROR, "P0: background object is misaligned: %p", obj);
        goto done;
    }

    /* Validate the singleton's class before reading the firmware-specific fields. */
    memcpy(&actual_vmt, obj, sizeof actual_vmt);
    if (!g_expected_background_vmt || actual_vmt != g_expected_background_vmt) {
        TG_LOG(H, TG_ERROR, "P0: VMT mismatch object=%p actual=%p expected=%p",
               obj, actual_vmt, g_expected_background_vmt);
        goto done;
    }

    /* 01.00.1600: ResourcesBitmap::Init copies XBitmap+0x0c/+0x14 to
     * resource +0x30/+0x34 and XBitmap+0x04 (XPoint FrameSize) to +0x38.
     * +0x41 is true only for delay>0 AND frame_count>1 (animated bitmap),
     * not a general validity flag. +0x54 is the separate Loaded property. */
    memcpy(&bitmap, (const char *)obj + P0_BITMAP_PTR_OFFSET, sizeof bitmap);
    memcpy(&frame_delay, (const char *)obj + P0_FRAME_DELAY_OFFSET, sizeof frame_delay);
    memcpy(&frame_count, (const char *)obj + P0_FRAME_COUNT_OFFSET, sizeof frame_count);
    memcpy(&packed_frame_size, (const char *)obj + P0_PACKED_FRAME_SIZE_OFFSET, sizeof packed_frame_size);
    memcpy(&animated, (const char *)obj + P0_ANIMATED_FLAG_OFFSET, sizeof animated);
    memcpy(&loaded, (const char *)obj + P0_LOADED_OFFSET, sizeof loaded);
    width = (uint32_t)packed_frame_size;
    height = (uint32_t)(packed_frame_size >> 32);

    TG_LOG(H, TG_INFO,
           "P0 metadata: object=%p vmt=%p xbitmap=%p size=%ux%u delay=%d frames=%d animated=%u loaded=%u root=%p root_calls=%lu",
           obj, actual_vmt, bitmap, width, height, frame_delay, frame_count,
           (unsigned int)animated, (unsigned int)loaded, root, root_calls);

    if (!bitmap || !loaded || !width || !height || width > 4096U || height > 4096U || frame_count < 1) {
        TG_LOG(H, TG_WARN, "P0: bitmap metadata is not usable; lock not attempted");
        goto done;
    }
    if (!g_p0_lock_bitmap || !g_p0_unlock_bitmap) {
        TG_LOG(H, TG_WARN, "P0: EwLockBitmap/EwUnlockBitmap unavailable; lock not attempted");
        goto done;
    }

    /* Read+write lock on one pixel. Read=1 asks EW to populate any shadow
     * buffer before unlock; no pixel bytes are changed by this probe. */
    p0_xrect area = { 0, 0, 1, 1 };
    p0_xbitmap_lock *lock = g_p0_lock_bitmap(bitmap, 0, area, 1, 1);
    if (!lock) {
        TG_LOG(H, TG_WARN, "P0: 1x1 read/write bitmap lock failed");
        goto done;
    }

    TG_LOG(H, TG_INFO,
           "P0 lock: lock=%p pixel1=%p pitch1x=%d pitch1y=%d pixel2=%p pitch2x=%d pitch2y=%d",
           (void *)lock, lock->pixel1, lock->pitch1x, lock->pitch1y,
           lock->pixel2, lock->pitch2x, lock->pitch2y);
    int lock_ok = lock->pixel1 != NULL && lock->pitch1x > 0 && lock->pitch1y > 0 &&
                  (!lock->pixel2 || (lock->pitch2x > 0 && lock->pitch2y > 0));
    g_p0_unlock_bitmap(lock);
    TG_LOG(H, lock_ok ? TG_INFO : TG_WARN,
           "P0 lock %s; unlocked without changing pixel bytes", lock_ok ? "passed" : "returned invalid plane metadata");

done:
    __atomic_store_n(&g_p0_pending, 0U, __ATOMIC_RELEASE);
}

static void p0_start(void *ctx) {
    (void)ctx;
    if (!g_display || !g_display->ui_post || !g_get_bitmap) {
        TG_LOG(H, TG_WARN, "P0 unavailable: getter or UI callback service missing");
        return;
    }
    unsigned int expected = 0;
    if (!__atomic_compare_exchange_n(&g_p0_pending, &expected, 1U, 0,
                                     __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
        TG_LOG(H, TG_INFO, "P0 inspection is already queued");
        return;
    }
    if (g_display->ui_post(p0_probe_on_ui, NULL) < 0) {
        __atomic_store_n(&g_p0_pending, 0U, __ATOMIC_RELEASE);
        TG_LOG(H, TG_WARN, "P0 could not queue UI inspection");
        return;
    }
    TG_LOG(H, TG_INFO, "P0 read-only bitmap inspection queued");
}

static const tg_menu_item P0_MENU_ITEM = {
    .id = "background.p0",
    .label = "P0 bitmap inspect",
    .subtitle = "1px read/write lock probe; no pixel changes",
    .icon_path = NULL,
    .on_select = p0_start,
    .ctx = NULL,
    .priority = 899
};

/* ---- end P0 ------------------------------------------------------------ */

/* ---- R2a: reversible 32x32 write + redraw smoke test ------------------ */
#define R2A_X                 944
#define R2A_Y                 524
#define R2A_W                  32
#define R2A_H                  32
#define R2A_BYTES (R2A_W * R2A_H * 4U)
#define R2A_SHOW_DELAY_MS    1500U
#define R2A_VISIBLE_MS       4000U

typedef void (*p0_invalidate_fn)(void *group, p0_xrect area);
static p0_invalidate_fn g_p0_invalidate;
static uint8_t g_r2a_backup[R2A_BYTES];
static void *g_r2a_object;
static void *g_r2a_bitmap;
static unsigned int g_r2a_active;
static unsigned int g_r2a_running;
static unsigned int g_r2a_cancel;
static int g_r2a_show_status; /* 0 queued/not started, 1 running, 2 shown, -1 failed */

static void r2a_sleep_ms(unsigned int ms) {
    struct timespec req = { (time_t)(ms / 1000U), (long)(ms % 1000U) * 1000000L };
    while (nanosleep(&req, &req) < 0 && errno == EINTR) {}
}

static int r2a_post_retry(void (*fn)(void *), unsigned int attempts) {
    for (unsigned int i = 0; i < attempts; i++) {
        if (!g_display || !g_display->ui_post) return -1;
        if (g_display->ui_post(fn, NULL) == 0) return 0;
        r2a_sleep_ms(50U);
    }
    return -1;
}

static int r2a_live_bitmap(void **obj_out, void **bitmap_out, void **root_out) {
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

static int r2a_lock_valid(const p0_xbitmap_lock *lock) {
    return lock && lock->pixel1 && lock->pitch1x == 4 &&
           lock->pitch1y >= R2A_W * 4 && lock->pitch1y <= 1048576 &&
           lock->pixel2 == NULL;
}

static void r2a_show_on_ui(void *arg) {
    (void)arg;
    int expected = 0;
    void *obj = NULL, *bitmap = NULL, *root = NULL;
    p0_xrect area = { R2A_X, R2A_Y, R2A_X + R2A_W, R2A_Y + R2A_H };
    p0_xbitmap_lock *lock;

    if (__atomic_load_n(&g_r2a_cancel, __ATOMIC_ACQUIRE) ||
        !__atomic_compare_exchange_n(&g_r2a_show_status, &expected, 1, 0,
                                     __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE))
        return;
    if (r2a_live_bitmap(&obj, &bitmap, &root) < 0) {
        TG_LOG(H, TG_WARN, "R2a: live bitmap/root validation failed; no pixels changed");
        __atomic_store_n(&g_r2a_show_status, -1, __ATOMIC_RELEASE);
        return;
    }

    /* Read+write lock: snapshot the exact 32x32 source region, then draw into
     * the same locked area. The row stride is Pitch1Y, not width*4. */
    lock = g_p0_lock_bitmap(bitmap, 0, area, 1, 1);
    if (!r2a_lock_valid(lock)) {
        if (lock) g_p0_unlock_bitmap(lock);
        TG_LOG(H, TG_WARN, "R2a: 32x32 read/write lock or packed BGRA plane validation failed; no pixels changed");
        __atomic_store_n(&g_r2a_show_status, -1, __ATOMIC_RELEASE);
        return;
    }

    for (int y = 0; y < R2A_H; y++) {
        uint8_t *row = (uint8_t *)lock->pixel1 + (size_t)y * (size_t)lock->pitch1y;
        memcpy(g_r2a_backup + (size_t)y * R2A_W * 4U, row, R2A_W * 4U);
    }
    for (int y = 0; y < R2A_H; y++) {
        uint8_t *row = (uint8_t *)lock->pixel1 + (size_t)y * (size_t)lock->pitch1y;
        for (int x = 0; x < R2A_W; x++) {
            uint8_t value = ((((x >> 2) ^ (y >> 2)) & 1) != 0) ? 0xffU : 0x00U;
            uint8_t *px = row + (size_t)x * 4U;
            px[0] = value; px[1] = value; px[2] = value; px[3] = 0xffU;
        }
    }
    g_r2a_object = obj;
    g_r2a_bitmap = bitmap;
    g_p0_unlock_bitmap(lock);
    __atomic_store_n(&g_r2a_active, 1U, __ATOMIC_RELEASE);
    __atomic_store_n(&g_r2a_show_status, 2, __ATOMIC_RELEASE);
    g_p0_invalidate(root, area);
    TG_LOG(H, TG_INFO, "R2a: 32x32 checkerboard shown at (%d,%d); original pixels backed up; auto-restore in %.1fs",
           R2A_X, R2A_Y, (double)R2A_VISIBLE_MS / 1000.0);
}

static void r2a_reload_fallback(void *obj, const char *reason) {
    if (obj && g_reload) {
        g_reload(obj);
        g_r2a_object = NULL;
        g_r2a_bitmap = NULL;
        __atomic_store_n(&g_r2a_active, 0U, __ATOMIC_RELEASE);
        TG_LOG(H, TG_WARN, "R2a: %s; requested DJI poster reload as restoration fallback", reason);
    } else {
        TG_LOG(H, TG_ERROR, "R2a RESTORE FAILED: %s; reboot goggles now to restore the RAM baseline", reason);
    }
}

static void r2a_restore_on_ui(void *arg) {
    (void)arg;
    void *obj = NULL, *bitmap = NULL, *root = NULL, *vmt = NULL;
    uint8_t loaded = 0;
    uint64_t packed = 0;
    p0_xrect area = { R2A_X, R2A_Y, R2A_X + R2A_W, R2A_Y + R2A_H };
    p0_xbitmap_lock *lock;

    if (!__atomic_load_n(&g_r2a_active, __ATOMIC_ACQUIRE)) return;
    if (!g_get_bitmap || !(obj = g_get_bitmap(NULL)) ||
        ((uintptr_t)obj & (sizeof(void *) - 1U))) {
        r2a_reload_fallback(NULL, "background object unavailable during restore");
        return;
    }
    memcpy(&vmt, obj, sizeof vmt);
    if (vmt != g_expected_background_vmt) {
        TG_LOG(H, TG_ERROR, "R2a RESTORE FAILED: background VMT changed; reboot goggles now to restore the RAM baseline");
        return;
    }
    memcpy(&bitmap, (const char *)obj + P0_BITMAP_PTR_OFFSET, sizeof bitmap);
    memcpy(&loaded, (const char *)obj + P0_LOADED_OFFSET, sizeof loaded);
    memcpy(&packed, (const char *)obj + P0_PACKED_FRAME_SIZE_OFFSET, sizeof packed);
    root = __atomic_load_n(&g_x1_root, __ATOMIC_ACQUIRE);
    if (obj != g_r2a_object || !bitmap || bitmap != g_r2a_bitmap || !loaded ||
        (uint32_t)packed != 1920U || (uint32_t)(packed >> 32) != 1080U || !root || !g_p0_invalidate) {
        r2a_reload_fallback(obj, "bitmap/root changed during temporary pattern");
        return;
    }

    /* Write-only restore matches core.display's proven popup_copy path. Every
     * byte in the dirty rectangle is overwritten from the saved source copy. */
    lock = g_p0_lock_bitmap(bitmap, 0, area, 0, 1);
    if (!r2a_lock_valid(lock)) {
        if (lock) g_p0_unlock_bitmap(lock);
        r2a_reload_fallback(obj, "restore write-lock failed or returned an unsupported plane");
        return;
    }
    for (int y = 0; y < R2A_H; y++) {
        uint8_t *row = (uint8_t *)lock->pixel1 + (size_t)y * (size_t)lock->pitch1y;
        memcpy(row, g_r2a_backup + (size_t)y * R2A_W * 4U, R2A_W * 4U);
    }
    g_p0_unlock_bitmap(lock);
    g_p0_invalidate(root, area);
    g_r2a_object = NULL;
    g_r2a_bitmap = NULL;
    __atomic_store_n(&g_r2a_active, 0U, __ATOMIC_RELEASE);
    TG_LOG(H, TG_INFO, "R2a: original 32x32 pixels restored and region invalidated");
}

static void *r2a_worker(void *arg) {
    (void)arg;
    r2a_sleep_ms(R2A_SHOW_DELAY_MS); /* give the user time to leave the menu */
    if (r2a_post_retry(r2a_show_on_ui, 40U) < 0) {
        TG_LOG(H, TG_WARN, "R2a: could not queue pattern callback; nothing changed");
        __atomic_store_n(&g_r2a_running, 0U, __ATOMIC_RELEASE);
        return NULL;
    }

    unsigned int waited = 0;
    for (;;) {
        int status = __atomic_load_n(&g_r2a_show_status, __ATOMIC_ACQUIRE);
        if (status == 2 || status < 0) break;
        if (status == 1) {
            /* Once the UI callback has begun, let it finish; never cancel a
             * callback halfway through a backup/write operation. */
            if (waited == 500U)
                TG_LOG(H, TG_WARN, "R2a: UI callback is still running; waiting before scheduling restoration");
        } else if (waited >= 500U) {
            int expected = 0;
            (void)__atomic_compare_exchange_n(&g_r2a_show_status, &expected, -1, 0,
                                              __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
            __atomic_store_n(&g_r2a_cancel, 1U, __ATOMIC_RELEASE);
            TG_LOG(H, TG_WARN, "R2a: UI callback did not start; pattern was cancelled before any pixel changes");
            __atomic_store_n(&g_r2a_running, 0U, __ATOMIC_RELEASE);
            return NULL;
        }
        waited++;
        r2a_sleep_ms(10U);
    }
    if (!__atomic_load_n(&g_r2a_active, __ATOMIC_ACQUIRE)) {
        __atomic_store_n(&g_r2a_running, 0U, __ATOMIC_RELEASE);
        return NULL;
    }

    r2a_sleep_ms(R2A_VISIBLE_MS);
    if (__atomic_load_n(&g_r2a_active, __ATOMIC_ACQUIRE)) {
        if (r2a_post_retry(r2a_restore_on_ui, 100U) < 0)
            TG_LOG(H, TG_ERROR, "R2a AUTO-RESTORE NOT QUEUED: select 'R2a restore now' or reboot goggles to restore the RAM baseline");
    }
    __atomic_store_n(&g_r2a_running, 0U, __ATOMIC_RELEASE);
    return NULL;
}

static void r2a_start(void *ctx) {
    (void)ctx;
    pthread_t thread;
    pthread_attr_t attr;
    unsigned int expected = 0;
    if (!g_display || !g_display->ui_post || !g_get_bitmap || !g_p0_lock_bitmap ||
        !g_p0_unlock_bitmap || !g_p0_invalidate) {
        TG_LOG(H, TG_WARN, "R2a unavailable: required bitmap, invalidation or UI-post API missing");
        return;
    }
    if (__atomic_load_n(&g_r2a_active, __ATOMIC_ACQUIRE) ||
        !__atomic_compare_exchange_n(&g_r2a_running, &expected, 1U, 0,
                                     __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
        TG_LOG(H, TG_WARN, "R2a: a pattern test or restoration is already active");
        return;
    }
    __atomic_store_n(&g_r2a_cancel, 0U, __ATOMIC_RELEASE);
    __atomic_store_n(&g_r2a_show_status, 0, __ATOMIC_RELEASE);
    int r = pthread_attr_init(&attr);
    if (!r) {
        r = pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
        if (!r) r = pthread_create(&thread, &attr, r2a_worker, NULL);
        pthread_attr_destroy(&attr);
    }
    if (r) {
        __atomic_store_n(&g_r2a_running, 0U, __ATOMIC_RELEASE);
        TG_LOG(H, TG_ERROR, "R2a could not start test worker: %d; no pixels changed", r);
        return;
    }
    TG_LOG(H, TG_INFO, "R2a queued: close the menu; a 32x32 center checkerboard appears briefly and auto-restores");
}

static void r2a_restore_now(void *ctx) {
    (void)ctx;
    if (!__atomic_load_n(&g_r2a_active, __ATOMIC_ACQUIRE)) {
        TG_LOG(H, TG_INFO, "R2a: no temporary pattern is active");
        return;
    }
    if (!g_display || !g_display->ui_post || g_display->ui_post(r2a_restore_on_ui, NULL) < 0) {
        TG_LOG(H, TG_ERROR, "R2a: restore callback could not be queued; retry or reboot goggles");
        return;
    }
    TG_LOG(H, TG_INFO, "R2a manual restore queued");
}

static const tg_menu_item R2A_MENU_ITEM = {
    .id = "background.r2a",
    .label = "R2a 32x32 render test",
    .subtitle = "Temporary center checkerboard; auto-restores",
    .icon_path = NULL,
    .on_select = r2a_start,
    .ctx = NULL,
    .priority = 898
};

static const tg_menu_item R2A_RESTORE_MENU_ITEM = {
    .id = "background.r2a.restore",
    .label = "R2a restore now",
    .subtitle = "Restore the saved wallpaper pixels immediately",
    .icon_path = NULL,
    .on_select = r2a_restore_now,
    .ctx = NULL,
    .priority = 897
};

/* ---- end R2a ---------------------------------------------------------- */

/* ---- R2P: 1920x1080 @ 30Hz full-screen live-bitmap stress test ----------- */
#define R2P_X                    0
#define R2P_Y                    0
#define R2P_W                    1920
#define R2P_H                    1080
#define R2P_BYTES (R2P_W * R2P_H * 4U)
#define R2P_TARGET_FRAMES        150U
#define R2P_MAX_FRAMES           170U
#define R2P_PERIOD_NS            33333333ULL
#define R2P_SETUP_MS             1500U
#define R2P_CALLBACK_TIMEOUT_MS  1000U
#define R2P_RESTORE_TIMEOUT_MS   5000U

typedef struct {
    uint64_t post_ns, run_ns, end_ns;
    uint64_t lock_ns, backup_ns, write_ns, unlock_ns, invalidate_ns;
    uint64_t ui_cpu_ns;
    unsigned long gui_frames;
    int status;
} r2p_sample;

static uint8_t g_r2p_backup[R2P_BYTES];
static r2p_sample g_r2p_samples[R2P_MAX_FRAMES];
static uint64_t g_r2p_latency[R2P_MAX_FRAMES];
static uint64_t g_r2p_intervals[R2P_MAX_FRAMES];
static uint64_t g_r2p_callback[R2P_MAX_FRAMES];
static uint64_t g_r2p_lock[R2P_MAX_FRAMES];
static uint64_t g_r2p_write[R2P_MAX_FRAMES];
static uint64_t g_r2p_unlock[R2P_MAX_FRAMES];
static uint64_t g_r2p_invalidate[R2P_MAX_FRAMES];
static sem_t g_r2p_done;
static int g_r2p_sem_ready;
static unsigned int g_r2p_pending;
static unsigned int g_r2p_active;
static unsigned int g_r2p_running;
static unsigned int g_r2p_abort;
static unsigned int g_r2p_count;
static unsigned int g_r2p_missed;
static unsigned int g_r2p_failed;
static int g_r2p_restore_status;
static void *g_r2p_object;
static void *g_r2p_bitmap;

static void r2p_restore_on_ui(void *arg);

static int r2p_lock_valid(const p0_xbitmap_lock *lock) {
    return lock && lock->pixel1 && lock->pitch1x == 4 &&
           lock->pitch1y >= R2P_W * 4 && lock->pitch1y <= 1048576 &&
           lock->pixel2 == NULL;
}

static void r2p_draw_frame(uint8_t *pixels, int pitch, unsigned int frame) {
    unsigned int bar = (frame * 13U) % R2P_W;
    for (int y = 0; y < R2P_H; y++) {
        uint8_t *row = pixels + (size_t)y * (size_t)pitch;
        for (int x = 0; x < R2P_W; x++) {
            int in_bar = x >= (int)bar && x < (int)bar + 20;
            uint8_t *px = row + (size_t)x * 4U;
            if (in_bar) {             /* BGRA: moving saturated red bar */
                px[0] = 0; px[1] = 48; px[2] = 255; px[3] = 255;
            } else if ((((unsigned int)x >> 4) ^ ((unsigned int)y >> 4)) & 1U) {
                px[0] = 224; px[1] = 224; px[2] = 224; px[3] = 255;
            } else {
                px[0] = 16; px[1] = 16; px[2] = 16; px[3] = 255;
            }
        }
    }
}

/* UI thread only. Restore the exact backed-up region; if DJI replaced the bitmap,
 * request a fresh decode of the original poster instead of writing to a stale pointer. */
static int r2p_restore_pixels_ui(void) {
    void *obj = NULL, *bitmap = NULL, *vmt = NULL, *root = NULL;
    uint8_t loaded = 0;
    p0_xrect area = { R2P_X, R2P_Y, R2P_X + R2P_W, R2P_Y + R2P_H };
    p0_xbitmap_lock *lock;

    if (!__atomic_load_n(&g_r2p_active, __ATOMIC_ACQUIRE)) return 0;
    if (!g_get_bitmap || !(obj = g_get_bitmap(NULL)) ||
        ((uintptr_t)obj & (sizeof(void *) - 1U))) {
        TG_LOG(H, TG_ERROR, "R2P RESTORE FAILED: background object unavailable; reboot goggles to restore RAM baseline");
        return -1;
    }
    memcpy(&vmt, obj, sizeof vmt);
    if (vmt != g_expected_background_vmt) {
        TG_LOG(H, TG_ERROR, "R2P RESTORE FAILED: background VMT changed; reboot goggles to restore RAM baseline");
        return -1;
    }
    memcpy(&bitmap, (const char *)obj + P0_BITMAP_PTR_OFFSET, sizeof bitmap);
    memcpy(&loaded, (const char *)obj + P0_LOADED_OFFSET, sizeof loaded);
    root = __atomic_load_n(&g_x1_root, __ATOMIC_ACQUIRE);

    if (obj != g_r2p_object || !bitmap || bitmap != g_r2p_bitmap || !loaded ||
        !root || !g_p0_invalidate) {
        if (g_reload) {
            g_reload(obj);
            g_r2p_object = NULL;
            g_r2p_bitmap = NULL;
            __atomic_store_n(&g_r2p_active, 0U, __ATOMIC_RELEASE);
            TG_LOG(H, TG_WARN, "R2P: bitmap/root changed; requested DJI poster reload as restoration fallback");
            return -1;
        }
        TG_LOG(H, TG_ERROR, "R2P RESTORE FAILED: bitmap/root changed and reload unavailable; reboot goggles");
        return -1;
    }

    lock = g_p0_lock_bitmap(bitmap, 0, area, 0, 1);
    if (!r2p_lock_valid(lock)) {
        if (lock) g_p0_unlock_bitmap(lock);
        if (g_reload) {
            g_reload(obj);
            g_r2p_object = NULL;
            g_r2p_bitmap = NULL;
            __atomic_store_n(&g_r2p_active, 0U, __ATOMIC_RELEASE);
            TG_LOG(H, TG_WARN, "R2P: restore write-lock failed; requested DJI poster reload as fallback");
            return -1;
        }
        TG_LOG(H, TG_ERROR, "R2P RESTORE FAILED: write-lock failed and reload unavailable; reboot goggles");
        return -1;
    }

    for (int y = 0; y < R2P_H; y++) {
        uint8_t *row = (uint8_t *)lock->pixel1 + (size_t)y * (size_t)lock->pitch1y;
        memcpy(row, g_r2p_backup + (size_t)y * R2P_W * 4U, R2P_W * 4U);
    }
    g_p0_unlock_bitmap(lock);
    g_p0_invalidate(root, area);
    g_r2p_object = NULL;
    g_r2p_bitmap = NULL;
    __atomic_store_n(&g_r2p_active, 0U, __ATOMIC_RELEASE);
    TG_LOG(H, TG_INFO, "R2P: original 1920x1080 pixels restored and full screen invalidated");
    return 0;
}

static void r2p_complete_callback(void) {
    if (g_r2p_sem_ready) sem_post(&g_r2p_done);
    __atomic_store_n(&g_r2p_pending, 0U, __ATOMIC_RELEASE);
}

static void r2p_frame_on_ui(void *arg) {
    size_t index = (size_t)(uintptr_t)arg;
    p0_xrect area = { R2P_X, R2P_Y, R2P_X + R2P_W, R2P_Y + R2P_H };
    p0_xbitmap_lock *lock = NULL;
    void *obj = NULL, *bitmap = NULL, *root = NULL;
    int first = !__atomic_load_n(&g_r2p_active, __ATOMIC_ACQUIRE);

    if (index >= R2P_MAX_FRAMES) {
        r2p_complete_callback();
        return;
    }
    r2p_sample *sample = &g_r2p_samples[index];
    sample->run_ns = e0_clock_ns(CLOCK_MONOTONIC);
    if (__atomic_load_n(&g_r2p_abort, __ATOMIC_ACQUIRE)) {
        if (__atomic_load_n(&g_r2p_active, __ATOMIC_ACQUIRE))
            (void)r2p_restore_pixels_ui();
        sample->status = -1;
        goto done;
    }
    if (r2a_live_bitmap(&obj, &bitmap, &root) < 0) {
        TG_LOG(H, TG_WARN, "R2P: live bitmap/root validation failed; stopping without another frame");
        sample->status = -1;
        __atomic_store_n(&g_r2p_abort, 1U, __ATOMIC_RELEASE);
        if (__atomic_load_n(&g_r2p_active, __ATOMIC_ACQUIRE))
            (void)r2p_restore_pixels_ui();
        goto done;
    }
    if (!first && (obj != g_r2p_object || bitmap != g_r2p_bitmap)) {
        TG_LOG(H, TG_WARN, "R2P: DJI replaced the background bitmap during test; aborting");
        sample->status = -1;
        __atomic_store_n(&g_r2p_abort, 1U, __ATOMIC_RELEASE);
        (void)r2p_restore_pixels_ui();
        goto done;
    }
    uint64_t lock_start = e0_clock_ns(CLOCK_MONOTONIC);
    if (first) lock = g_p0_lock_bitmap(bitmap, 0, area, 1, 1);
    else lock = g_p0_lock_bitmap(bitmap, 0, area, 0, 1);
    sample->lock_ns = e0_clock_ns(CLOCK_MONOTONIC) - lock_start;
    if (!r2p_lock_valid(lock)) {
        if (lock) g_p0_unlock_bitmap(lock);
        TG_LOG(H, TG_WARN, "R2P: 1920x1080 bitmap lock/plane validation failed; aborting");
        sample->status = -1;
        __atomic_store_n(&g_r2p_abort, 1U, __ATOMIC_RELEASE);
        if (__atomic_load_n(&g_r2p_active, __ATOMIC_ACQUIRE))
            (void)r2p_restore_pixels_ui();
        goto done;
    }
    if (first) {
        uint64_t t = e0_clock_ns(CLOCK_MONOTONIC);
        for (int y = 0; y < R2P_H; y++) {
            const uint8_t *row = (const uint8_t *)lock->pixel1 + (size_t)y * (size_t)lock->pitch1y;
            memcpy(g_r2p_backup + (size_t)y * R2P_W * 4U, row, R2P_W * 4U);
        }
        sample->backup_ns = e0_clock_ns(CLOCK_MONOTONIC) - t;
        g_r2p_object = obj;
        g_r2p_bitmap = bitmap;
        __atomic_store_n(&g_r2p_active, 1U, __ATOMIC_RELEASE);
    }

    uint64_t write_start = e0_clock_ns(CLOCK_MONOTONIC);
    r2p_draw_frame((uint8_t *)lock->pixel1, lock->pitch1y, (unsigned int)index);
    sample->write_ns = e0_clock_ns(CLOCK_MONOTONIC) - write_start;

    uint64_t unlock_start = e0_clock_ns(CLOCK_MONOTONIC);
    g_p0_unlock_bitmap(lock);
    sample->unlock_ns = e0_clock_ns(CLOCK_MONOTONIC) - unlock_start;

    uint64_t invalidate_start = e0_clock_ns(CLOCK_MONOTONIC);
    g_p0_invalidate(root, area);
    sample->invalidate_ns = e0_clock_ns(CLOCK_MONOTONIC) - invalidate_start;
    sample->gui_frames = g_display && g_display->frames ? g_display->frames() : 0;
    sample->ui_cpu_ns = e0_clock_ns(CLOCK_THREAD_CPUTIME_ID);
    sample->status = 0;

    /* If a manual stop or timeout arrived during the write, restore before
     * releasing this callback to the worker. Never queue a second writer. */
    if (__atomic_load_n(&g_r2p_abort, __ATOMIC_ACQUIRE)) {
        sample->status = -1;
        (void)r2p_restore_pixels_ui();
    }

done:
    sample->end_ns = e0_clock_ns(CLOCK_MONOTONIC);
    if (!sample->ui_cpu_ns) sample->ui_cpu_ns = e0_clock_ns(CLOCK_THREAD_CPUTIME_ID);
    r2p_complete_callback();
}

static int r2p_wait_one(unsigned int timeout_ms) {
    struct timespec ts;
    uint64_t until = e0_clock_ns(CLOCK_MONOTONIC) + (uint64_t)timeout_ms * 1000000ULL;
    if (clock_gettime(CLOCK_REALTIME, &ts) < 0) return -1;
    ts.tv_sec += (time_t)(timeout_ms / 1000U);
    ts.tv_nsec += (long)(timeout_ms % 1000U) * 1000000L;
    if (ts.tv_nsec >= 1000000000L) { ts.tv_sec++; ts.tv_nsec -= 1000000000L; }
    while (sem_timedwait(&g_r2p_done, &ts) < 0) {
        if (errno == EINTR) continue;
        return -1;
    }
    while (__atomic_load_n(&g_r2p_pending, __ATOMIC_ACQUIRE)) {
        if (e0_clock_ns(CLOCK_MONOTONIC) >= until) return -1;
        struct timespec pause = { 0, 100000L };
        nanosleep(&pause, NULL);
    }
    return 0;
}

static int r2p_queue_restore(void) {
    unsigned int expected = 0;
    if (!__atomic_compare_exchange_n(&g_r2p_pending, &expected, 1U, 0,
                                     __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) return -1;
    if (!g_display || !g_display->ui_post || g_display->ui_post(r2p_restore_on_ui, NULL) < 0) {
        __atomic_store_n(&g_r2p_pending, 0U, __ATOMIC_RELEASE);
        return -1;
    }
    return 0;
}

static void r2p_restore_on_ui(void *arg) {
    (void)arg;
    int r = r2p_restore_pixels_ui();
    __atomic_store_n(&g_r2p_restore_status, r == 0 ? 1 : -1, __ATOMIC_RELEASE);
    r2p_complete_callback();
}

static void r2p_report(uint64_t start_ns, uint64_t end_ns,
                       uint64_t process_cpu_start, uint64_t process_cpu_end) {
    size_t n = g_r2p_count, ni = 0;
    uint64_t first_run = 0, last_run = 0, first_ui = 0, last_ui = 0;
    unsigned long first_frames = 0, last_frames = 0;
    for (size_t i = 0; i < n; i++) {
        const r2p_sample *s = &g_r2p_samples[i];
        g_r2p_latency[i] = s->run_ns >= s->post_ns ? s->run_ns - s->post_ns : 0;
        g_r2p_callback[i] = s->end_ns >= s->run_ns ? s->end_ns - s->run_ns : 0;
        g_r2p_lock[i] = s->lock_ns;
        g_r2p_write[i] = s->write_ns;
        g_r2p_unlock[i] = s->unlock_ns;
        g_r2p_invalidate[i] = s->invalidate_ns;
        if (i) g_r2p_intervals[ni++] = s->run_ns - g_r2p_samples[i - 1U].run_ns;
        if (!i) { first_run = s->run_ns; first_ui = s->ui_cpu_ns; first_frames = s->gui_frames; }
        last_run = s->run_ns; last_ui = s->ui_cpu_ns; last_frames = s->gui_frames;
    }
    qsort(g_r2p_latency, n, sizeof g_r2p_latency[0], e0_u64_cmp);
    qsort(g_r2p_callback, n, sizeof g_r2p_callback[0], e0_u64_cmp);
    qsort(g_r2p_lock, n, sizeof g_r2p_lock[0], e0_u64_cmp);
    qsort(g_r2p_write, n, sizeof g_r2p_write[0], e0_u64_cmp);
    qsort(g_r2p_unlock, n, sizeof g_r2p_unlock[0], e0_u64_cmp);
    qsort(g_r2p_invalidate, n, sizeof g_r2p_invalidate[0], e0_u64_cmp);
    qsort(g_r2p_intervals, ni, sizeof g_r2p_intervals[0], e0_u64_cmp);

    uint64_t wall_ns = end_ns > start_ns ? end_ns - start_ns : 0;
    uint64_t active_ns = last_run > first_run ? last_run - first_run : 0;
    double rate = wall_ns ? (double)n * 1.0e9 / (double)wall_ns : 0.0;
    double process_pct = wall_ns && process_cpu_end >= process_cpu_start
        ? (double)(process_cpu_end - process_cpu_start) * 100.0 / (double)wall_ns : 0.0;
    double ui_pct = active_ns && last_ui >= first_ui
        ? (double)(last_ui - first_ui) * 100.0 / (double)active_ns : 0.0;
    double gui_fps = active_ns && last_frames >= first_frames
        ? (double)(last_frames - first_frames) * 1.0e9 / (double)active_ns : 0.0;

    TG_LOG(H, TG_INFO, "R2P result: frames=%u rate=%.2fHz missed=%u failed=%u restored=%d",
           (unsigned int)n, rate, g_r2p_missed, g_r2p_failed,
           __atomic_load_n(&g_r2p_restore_status, __ATOMIC_ACQUIRE));
    TG_LOG(H, TG_INFO, "R2P queue_ms p50=%.3f p95=%.3f p99=%.3f max=%.3f; interval_ms p50=%.3f p95=%.3f max=%.3f",
           (double)e0_percentile(g_r2p_latency, n, 50) / 1.0e6,
           (double)e0_percentile(g_r2p_latency, n, 95) / 1.0e6,
           (double)e0_percentile(g_r2p_latency, n, 99) / 1.0e6,
           n ? (double)g_r2p_latency[n - 1U] / 1.0e6 : 0.0,
           (double)e0_percentile(g_r2p_intervals, ni, 50) / 1.0e6,
           (double)e0_percentile(g_r2p_intervals, ni, 95) / 1.0e6,
           ni ? (double)g_r2p_intervals[ni - 1U] / 1.0e6 : 0.0);
    TG_LOG(H, TG_INFO, "R2P callback_ms p50=%.3f p95=%.3f max=%.3f; lock_ms p95=%.3f; write_ms p95=%.3f; unlock_ms p95=%.3f; invalidate_ms p95=%.3f",
           (double)e0_percentile(g_r2p_callback, n, 50) / 1.0e6,
           (double)e0_percentile(g_r2p_callback, n, 95) / 1.0e6,
           n ? (double)g_r2p_callback[n - 1U] / 1.0e6 : 0.0,
           (double)e0_percentile(g_r2p_lock, n, 95) / 1.0e6,
           (double)e0_percentile(g_r2p_write, n, 95) / 1.0e6,
           (double)e0_percentile(g_r2p_unlock, n, 95) / 1.0e6,
           (double)e0_percentile(g_r2p_invalidate, n, 95) / 1.0e6);
    TG_LOG(H, TG_INFO, "R2P CPU: process=%.1f%% ui_thread=%.1f%% GUI=%.1fFPS backup_ms=%.3f",
           process_pct, ui_pct, gui_fps,
           n ? (double)g_r2p_samples[0].backup_ns / 1.0e6 : 0.0);
}

static void *r2p_worker(void *arg) {
    (void)arg;
    e0_sleep_until(e0_clock_ns(CLOCK_MONOTONIC) + (uint64_t)R2P_SETUP_MS * 1000000ULL);
    if (__atomic_load_n(&g_r2p_abort, __ATOMIC_ACQUIRE)) goto finished;

    uint64_t start = e0_clock_ns(CLOCK_MONOTONIC);
    uint64_t process_cpu_start = e0_clock_ns(CLOCK_PROCESS_CPUTIME_ID);
    TG_LOG(H, TG_INFO, "R2P start: 1920x1080 full-screen live bitmap stress at 30Hz for 5s; 150 target frames; full wallpaper backed up first");

    unsigned int slot = 0;
    while (slot < R2P_TARGET_FRAMES && !__atomic_load_n(&g_r2p_abort, __ATOMIC_ACQUIRE)) {
        uint64_t deadline = start + (uint64_t)slot * R2P_PERIOD_NS;
        e0_sleep_until(deadline);
        uint64_t now = e0_clock_ns(CLOCK_MONOTONIC);
        if (now > deadline + R2P_PERIOD_NS) {
            unsigned int skip = (unsigned int)((now - deadline) / R2P_PERIOD_NS);
            if (!skip) skip = 1U;
            if (slot + skip >= R2P_TARGET_FRAMES) {
                g_r2p_missed += R2P_TARGET_FRAMES - slot;
                break;
            }
            g_r2p_missed += skip;
            slot += skip;
            continue;
        }

        if (g_r2p_count >= R2P_MAX_FRAMES) { g_r2p_failed++; break; }
        unsigned int index = g_r2p_count;
        r2p_sample *sample = &g_r2p_samples[index];
        memset(sample, 0, sizeof *sample);
        sample->post_ns = now;
        unsigned int expected = 0;
        if (!__atomic_compare_exchange_n(&g_r2p_pending, &expected, 1U, 0,
                                         __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
            g_r2p_missed++;
            break;
        }
        if (!g_display || !g_display->ui_post ||
            g_display->ui_post(r2p_frame_on_ui, (void *)(uintptr_t)index) < 0) {
            __atomic_store_n(&g_r2p_pending, 0U, __ATOMIC_RELEASE);
            g_r2p_failed++;
            __atomic_store_n(&g_r2p_abort, 1U, __ATOMIC_RELEASE);
            break;
        }
        if (r2p_wait_one(R2P_CALLBACK_TIMEOUT_MS) < 0) {
            TG_LOG(H, TG_WARN, "R2P callback exceeded %ums; stopping frame submissions and requesting restoration",
                   R2P_CALLBACK_TIMEOUT_MS);
            __atomic_store_n(&g_r2p_abort, 1U, __ATOMIC_RELEASE);
            if (r2p_wait_one(R2P_RESTORE_TIMEOUT_MS) < 0) {
                TG_LOG(H, TG_ERROR, "R2P UI callback remains outstanding; if the test pattern remains, reboot goggles to restore RAM baseline");
                g_r2p_failed++;
                goto report;
            }
            g_r2p_failed++;
            break;
        }
        if (sample->status < 0) {
            g_r2p_failed++;
            break;
        }
        g_r2p_count++;
        slot++;
    }

    if (__atomic_load_n(&g_r2p_active, __ATOMIC_ACQUIRE) &&
        !__atomic_load_n(&g_r2p_pending, __ATOMIC_ACQUIRE)) {
        int queued = -1;
        for (unsigned int i = 0; i < 100U && queued < 0; i++) {
            queued = r2p_queue_restore();
            if (queued < 0) {
                struct timespec pause = { 0, 50000000L };
                nanosleep(&pause, NULL);
            }
        }
        if (queued == 0) {
            if (r2p_wait_one(R2P_RESTORE_TIMEOUT_MS) < 0)
                TG_LOG(H, TG_ERROR, "R2P AUTO-RESTORE callback timed out; select 'R2P restore now' or reboot goggles");
        } else {
            TG_LOG(H, TG_ERROR, "R2P AUTO-RESTORE could not be queued; select 'R2P restore now' or reboot goggles");
        }
    }

report:
    r2p_report(start, e0_clock_ns(CLOCK_MONOTONIC), process_cpu_start,
               e0_clock_ns(CLOCK_PROCESS_CPUTIME_ID));
finished:
    __atomic_store_n(&g_r2p_running, 0U, __ATOMIC_RELEASE);
    TG_LOG(H, TG_INFO, "R2P test worker finished");
    return NULL;
}

static void r2p_start(void *ctx) {
    (void)ctx;
    pthread_t thread;
    pthread_attr_t attr;
    unsigned int expected = 0;
    if (!g_r2p_sem_ready || !g_display || !g_display->ui_post || !g_get_bitmap ||
        !g_p0_lock_bitmap || !g_p0_unlock_bitmap || !g_p0_invalidate || !g_expected_background_vmt) {
        TG_LOG(H, TG_WARN, "R2P unavailable: required bitmap/UI APIs or completion semaphore missing");
        return;
    }
    if (__atomic_load_n(&g_r2p_active, __ATOMIC_ACQUIRE) ||
        __atomic_load_n(&g_r2p_pending, __ATOMIC_ACQUIRE) ||
        __atomic_load_n(&g_r2p_running, __ATOMIC_ACQUIRE) ||
        __atomic_load_n(&g_r2a_active, __ATOMIC_ACQUIRE) ||
        __atomic_load_n(&g_r2a_running, __ATOMIC_ACQUIRE) ||
        !__atomic_compare_exchange_n(&g_r2p_running, &expected, 1U, 0,
                                     __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
        TG_LOG(H, TG_WARN, "R2P: another bitmap test or restoration is active");
        return;
    }
    while (sem_trywait(&g_r2p_done) == 0) {}
    g_r2p_count = g_r2p_missed = g_r2p_failed = 0;
    g_r2p_restore_status = 0;
    __atomic_store_n(&g_r2p_abort, 0U, __ATOMIC_RELEASE);
    int r = pthread_attr_init(&attr);
    if (!r) {
        r = pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
        if (!r) r = pthread_create(&thread, &attr, r2p_worker, NULL);
        pthread_attr_destroy(&attr);
    }
    if (r) {
        __atomic_store_n(&g_r2p_running, 0U, __ATOMIC_RELEASE);
        TG_LOG(H, TG_ERROR, "R2P could not start worker: %d; no pixels changed", r);
        return;
    }
    TG_LOG(H, TG_INFO, "R2P queued: close the menu; full-screen 1920x1080 test begins in 1.5s and auto-restores after 5s");
}

static void r2p_restore_now(void *ctx) {
    (void)ctx;
    __atomic_store_n(&g_r2p_abort, 1U, __ATOMIC_RELEASE);
    if (__atomic_load_n(&g_r2p_pending, __ATOMIC_ACQUIRE) ||
        __atomic_load_n(&g_r2p_running, __ATOMIC_ACQUIRE)) {
        TG_LOG(H, TG_WARN, "R2P stop requested; current worker/callback will restore before another frame");
        return;
    }
    if (!__atomic_load_n(&g_r2p_active, __ATOMIC_ACQUIRE)) {
        TG_LOG(H, TG_INFO, "R2P: no temporary region is active");
        return;
    }
    int queued = r2p_queue_restore();
    if (queued < 0) TG_LOG(H, TG_ERROR, "R2P restore could not be queued; retry or reboot goggles");
    else TG_LOG(H, TG_INFO, "R2P manual restore queued");
}

static const tg_menu_item R2P_MENU_ITEM = {
    .id = "background.r2p",
    .label = "R2P full-screen 1080p 30Hz test",
    .subtitle = "5-second full-screen stress test; auto-restores",
    .icon_path = NULL,
    .on_select = r2p_start,
    .ctx = NULL,
    .priority = 896
};

static const tg_menu_item R2P_RESTORE_MENU_ITEM = {
    .id = "background.r2p.restore",
    .label = "R2P restore now",
    .subtitle = "Stop test and restore the saved full-screen wallpaper",
    .icon_path = NULL,
    .on_select = r2p_restore_now,
    .ctx = NULL,
    .priority = 895
};

/* ---- end R2P ----------------------------------------------------------- */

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
    g_get_bitmap = (get_bitmap_fn)dlsym(RTLD_DEFAULT, "ZV902Resources_GetBackgroundExternalBitmap");
    g_reload = (reload_fn)dlsym(RTLD_DEFAULT, "DuBitmapExternBitmap_Reload");
    g_expected_background_vmt = dlsym(RTLD_DEFAULT, "__vmt_DuBitmapExternBitmap");
    g_p0_lock_bitmap = (p0_lock_bitmap_fn)dlsym(RTLD_DEFAULT, "EwLockBitmap");
    g_p0_unlock_bitmap = (p0_unlock_bitmap_fn)dlsym(RTLD_DEFAULT, "EwUnlockBitmap");
    g_p0_invalidate = (p0_invalidate_fn)dlsym(RTLD_DEFAULT, "CoreGroup__InvalidateArea");
    if (!g_get_bitmap) g_reload = NULL;
    g_display = H->service_get(TG_SERVICE_DISPLAY, 2);
    x1_root_symbol_preflight();
    if (sem_init(&g_r2p_done, 0, 0) == 0) g_r2p_sem_ready = 1;
    else TG_LOG(H, TG_WARN, "R2P performance test unavailable: completion semaphore initialization failed");
    g_menu = H->service_get(TG_SERVICE_MENU, TG_MENU_VERSION);
    if (sem_init(&g_e0_done, 0, 0) == 0) {
        g_e0_sem_ready = 1;
        if (g_menu && g_menu->add) {
            if (g_menu->add(&E0_MENU_ITEM) < 0)
                TG_LOG(H, TG_WARN, "E0 diagnostic menu entry could not be registered");
            else
                TG_LOG(H, TG_INFO, "E0 diagnostic available in the TinkerGlass menu");
            if (g_menu->add(&P0_MENU_ITEM) < 0)
                TG_LOG(H, TG_WARN, "P0 diagnostic menu entry could not be registered");
            else
                TG_LOG(H, TG_INFO, "P0 read-only inspection available in the TinkerGlass menu");
            if (g_menu->add(&R2A_MENU_ITEM) < 0)
                TG_LOG(H, TG_WARN, "R2a render-test menu entry could not be registered");
            else
                TG_LOG(H, TG_INFO, "R2a reversible render test available in the TinkerGlass menu");
            if (g_menu->add(&R2A_RESTORE_MENU_ITEM) < 0)
                TG_LOG(H, TG_WARN, "R2a restore menu entry could not be registered");
            if (g_menu->add(&R2P_MENU_ITEM) < 0)
                TG_LOG(H, TG_WARN, "R2P performance-test menu entry could not be registered");
            else
                TG_LOG(H, TG_INFO, "R2P full-screen 1080p performance test available in the TinkerGlass menu");
            if (g_menu->add(&R2P_RESTORE_MENU_ITEM) < 0)
                TG_LOG(H, TG_WARN, "R2P restore menu entry could not be registered");
        } else {
            TG_LOG(H, TG_WARN, "E0 diagnostic unavailable: menu service missing");
        }
    } else {
        TG_LOG(H, TG_WARN, "E0 diagnostic unavailable: semaphore initialization failed");
    }
    if (!g_reload || !g_display)
        TG_LOG(H, TG_WARN, "background: no live refresh here (%s); a new choice shows after the next UI start",
               g_reload ? "no ui_post" : "bitmap symbols missing");
    video_file_probe();
    __atomic_store_n(&g_ready, 1, __ATOMIC_RELEASE);
    if (g_menu && g_menu->add && g_menu->add(&NATIVE_STOP_MENU_ITEM) >= 0) {
        if (g_reload && g_display && g_p0_lock_bitmap && g_p0_unlock_bitmap && g_p0_invalidate)
            native_init();
        else
            TG_LOG(H, TG_WARN, "MP4 wallpaper not started: bitmap restore or display APIs unavailable");
    } else {
        TG_LOG(H, TG_WARN, "MP4 wallpaper not started: stop menu could not be registered");
    }
    return 0;
}
