/*
 * head_gestures.c — thin dji_glasses preload bridge for Head Gestures (Goggles 3, fw 01.00.1600).
 *
 * Responsibilities inside dji_glasses (kept minimal for crash isolation):
 *   1. Starts head_gestures_daemon at session boot when auto_start=1 (and stops it on live
 *      config change if auto_start is turned off).
 *   2. Samples verified DJI runtime state every 250 ms (DuOSDCommonStatus connected/armed on
 *      the UI thread via core.display->ui_post, RecordManager::getRecState(), VstManager state,
 *      and analog service.lock) and publishes changes to a small RAM state file in TG_PATH_RAM_TMP
 *      (zero flash wear).
 *   3. Listens on a non-blocking SOCK_DGRAM Unix socket in TG_PATH_RAM_TMP for single-byte action
 *      commands from head_gestures_daemon:
 *        'R'  Toggle goggles 1080p DVR (RecordManager::startRecord / stopRecord)
 *        'M'  Toggle buzzer Quick Mute (interposes gs_buzzer_playback only while muted)
 *        'V'  Toggle Real View (VstManager — strictly refused while armed or in Analog mode)
 *        'C'  Open Tinkerglass console (TG_FILE_LAUNCH — strictly refused while armed)
 *
 * All 100 Hz IMU handling, gesture DSP, thermal/battery/SD telemetry, and overlay rendering
 * live in the separate head_gestures_daemon process.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "tg.h"
#include "tg_request.h"
#include "tg_sym.h"
#include "gesture.h"

TG_MOD("head_gestures");

enum { REC_IDLE = 1, REC_STARTING = 2, REC_RECORDING = 3, REC_STOPPING = 4 };

typedef int (*gs_playback_fn)(void *, unsigned int, unsigned int, int);

static const tg_host *H;
static const tg_display_api *g_display;
static volatile int g_active;
static volatile int g_quick_mute;
static volatile int g_auto_start = 1;
static volatile int g_want_restart_check;
static gs_playback_fn g_real_note;

static char g_daemon_bin[300];
static char g_run_dir[256];
static char g_cfg_file[256];
static char g_cmd_sock[256];
static char g_live_state[256];

/* Verified DJI Goggles 3 fw 01.00.1600 symbols (matching mods/analog & core.display) */
static struct {
    void *(*auto_object)(void *, void *);
    void *status, *status_class;
    int (*connected)(void *), (*motors)(void *);

    void *(*rec_get)(void);
    int (*rec_start)(void *), (*rec_stop)(void *), (*rec_state)(void *);
    void **rec_instance;

    void *(*vst_get)(void);
    int (*vst_state)(void *);
    void (*vst_toggle)(void *);
    void *(*vlv_get)(void);
    void (*vlv_toggle)(void *);
} D;

static volatile int g_connected;
static volatile int g_armed;
static volatile int g_ui_pending;

static int g_rec_seq;
static int g_rec_err;
static int g_rec_action;
static int g_vst_seq;
static int g_vst_ok;
static int g_vst_open;

static int64_t mono_s(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec;
}

/* Exported: only mutes buzzer notes while Quick Mute is active; otherwise transparent. */
__attribute__((visibility("default")))
int gs_buzzer_playback(void *buzzer, unsigned int hz, unsigned int duty, int ms) {
    if (__atomic_load_n(&g_active, __ATOMIC_ACQUIRE) &&
        __atomic_load_n(&g_quick_mute, __ATOMIC_RELAXED)) {
        if (ms > 0) usleep((useconds_t)ms * 1000u);
        return 0;
    }
    gs_playback_fn real = __atomic_load_n(&g_real_note, __ATOMIC_RELAXED);
    if (!real) {
        real = (gs_playback_fn)dlsym(RTLD_NEXT, "gs_buzzer_playback");
        __atomic_store_n(&g_real_note, real, __ATOMIC_RELAXED);
    }
    return real ? real(buzzer, hz, duty, ms) : -1;
}

static void resolve_dji_symbols(void) {
    *(void **)&D.auto_object = tg_sym("EwGetAutoObject");
    D.status = tg_sym("DuOSDgCommonStatus");
    D.status_class = tg_sym("__vmt_DuOSDCommonStatus");
    *(void **)&D.connected = tg_sym("DuOSDCommonStatus_OnGetIsUavConnectedProp");
    *(void **)&D.motors = tg_sym("DuOSDCommonStatus_OnGetIsMotorUpProp");

    *(void **)&D.rec_get = tg_sym("_ZN13RecordManager11getInstanceEv");
    *(void **)&D.rec_start = tg_sym("_ZN13RecordManager11startRecordEv");
    *(void **)&D.rec_stop = tg_sym("_ZN13RecordManager10stopRecordEv");
    *(void **)&D.rec_state = tg_sym("_ZN13RecordManager11getRecStateEv");
    D.rec_instance = (void **)tg_sym("_ZN13RecordManager9mInstanceE");

    *(void **)&D.vst_get = tg_sym("_ZN10VstManager11getInstanceEv");
    *(void **)&D.vst_state = tg_sym("_ZNK10VstManager11getVstStateEv");
    *(void **)&D.vst_toggle = tg_sym("_ZN10VstManager29triggerNormalVstToggleRequestEv");
    *(void **)&D.vlv_get = tg_sym("_ZN16VirtualLvManager11getInstanceEv");
    *(void **)&D.vlv_toggle = tg_sym("_ZN16VirtualLvManager32triggerVirtualToggleRequestByIMUEv");
    TG_LOG(H, TG_INFO, "symbols: rec=%d vst=%d vlv=%d",
           (D.rec_get && D.rec_start && D.rec_stop && D.rec_state) ? 1 : 0,
           (D.vst_get && D.vst_state && D.vst_toggle) ? 1 : 0,
           (D.vlv_get && D.vlv_toggle) ? 1 : 0);
}

/* Runs on Embedded Wizard UI thread via core.display->ui_post */
static void sample_ui_status(void *arg) {
    (void)arg;
    if (D.auto_object && D.status && D.status_class && D.connected) {
        void *s = D.auto_object(D.status, D.status_class);
        int conn = s ? ((D.connected(s) & 0xff) != 0) : 0;
        int arm = (s && conn && D.motors) ? ((D.motors(s) & 0xff) != 0) : 0;
        __atomic_store_n(&g_connected, conn, __ATOMIC_RELAXED);
        __atomic_store_n(&g_armed, arm, __ATOMIC_RELAXED);
    }
    __atomic_store_n(&g_ui_pending, 0, __ATOMIC_RELEASE);
}

static int analog_active(void) {
    char p[256];
    snprintf(p, sizeof p, "%s/service.lock", TG_PATH_ANALOG_DIR);
    int fd = open(p, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    int held = flock(fd, LOCK_SH | LOCK_NB) != 0;
    close(fd);
    return held;
}

static int rec_active(void) {
    void *rm = D.rec_instance ? *D.rec_instance : NULL;
    if (!rm || !D.rec_state) return 0;
    int st = D.rec_state(rm);
    return st == REC_STARTING || st == REC_RECORDING;
}

static int vst_active(void) {
    if (!D.vst_get || !D.vst_state) return 0;
    void *v = D.vst_get();
    return v && (D.vst_state(v) & 1);
}

static void toggle_record(void) {
    if (!D.rec_get || !D.rec_start || !D.rec_stop || !D.rec_state) {
        TG_LOG(H, TG_WARN, "record toggle: RecordManager symbols unavailable");
        g_rec_err = HG_REC_ERR_NO_SERVICE;
        g_rec_action = 1;
        g_rec_seq++;
        return;
    }
    void *rm = D.rec_get();
    if (!rm) {
        TG_LOG(H, TG_WARN, "record toggle: RecordManager instance is NULL");
        g_rec_err = HG_REC_ERR_NO_SERVICE;
        g_rec_action = 1;
        g_rec_seq++;
        return;
    }
    int st = D.rec_state(rm);
    if (st == REC_STOPPING) {
        g_rec_err = HG_REC_ERR_STOPPING;
        g_rec_action = 0;
        g_rec_seq++;
        return;
    }
    int want_start = !(st == REC_STARTING || st == REC_RECORDING);
    int r = want_start ? D.rec_start(rm) : D.rec_stop(rm);
    g_rec_err = r;
    g_rec_action = want_start;
    g_rec_seq++;
    TG_LOG(H, r ? TG_WARN : TG_INFO, "gesture: DVR %s (was %d): %d",
           want_start ? "start" : "stop", st, r);
}

static int wait_vst_change(int was_open) {
    for (int i = 0; i < 12; i++) {
        usleep(50000);
        if (vst_active() != was_open) return 1;
    }
    return 0;
}

static void toggle_realview(void) {
    int has_vst = (D.vst_get && D.vst_state && D.vst_toggle);
    int has_vlv = (D.vlv_get && D.vlv_toggle);
    if (!has_vst && !has_vlv) {
        TG_LOG(H, TG_WARN, "realview toggle: VstManager/VirtualLvManager symbols unavailable");
        g_vst_ok = 0;
        g_vst_open = 0;
        g_vst_seq++;
        return;
    }
    int open_now = vst_active();
    /* Closing Real View is always safe; opening is blocked while armed or in Analog mode. */
    if (!open_now && (__atomic_load_n(&g_armed, __ATOMIC_RELAXED) || analog_active())) {
        TG_LOG(H, TG_INFO, "gesture: Real View blocked (%s)",
               __atomic_load_n(&g_armed, __ATOMIC_RELAXED) ? "aircraft armed" : "analog active");
        g_vst_ok = 0;
        g_vst_open = 0;
        g_vst_seq++;
        return;
    }
    /* Goggles 3 defaults to Virtual Liveview (type 1, cameras + PiP); try VirtualLvManager first,
     * and if DJI is configured for Normal full-screen Real View (type 0), fall back to VstManager. */
    int changed = 0;
    if (has_vlv) {
        void *vlv = D.vlv_get();
        if (vlv) {
            D.vlv_toggle(vlv);
            TG_LOG(H, TG_INFO, "gesture: Real View (VirtualLv) %s", open_now ? "closing" : "opening");
            changed = D.vst_get && D.vst_state ? wait_vst_change(open_now) : 1;
        }
    }
    if (!changed && has_vst) {
        void *v = D.vst_get();
        if (v) {
            D.vst_toggle(v);
            TG_LOG(H, TG_INFO, "gesture: Real View (NormalVst) %s", open_now ? "closing" : "opening");
            changed = wait_vst_change(open_now);
        }
    }
    g_vst_ok = changed;
    g_vst_open = changed ? !open_now : open_now;
    g_vst_seq++;
    if (!changed) TG_LOG(H, TG_WARN, "gesture: Real View state did not change (was %d)", open_now);
}

static void open_console(void) {
    if (__atomic_load_n(&g_armed, __ATOMIC_RELAXED)) {
        TG_LOG(H, TG_INFO, "gesture: Open Console blocked while aircraft is armed");
        return;
    }
    static const char line[] = "core.settings\n";
    char prefix[300], path[TG_REQUEST_PATH];
    snprintf(prefix, sizeof prefix, "%s/%s", TG_PATH_RUN, TG_FILE_LAUNCH);
    if (tg_request_put(prefix, "head_gestures", line, sizeof line - 1, path, sizeof path) < 0)
        TG_LOG(H, TG_WARN, "gesture: Open Console request failed: %s", strerror(errno));
    else
        TG_LOG(H, TG_INFO, "gesture: Open Console requested");
}

static void run_daemon_ctl(const char *cmd, int watch_pid) {
    extern char **environ;
    static char *env[256];
    char env_run[300], env_cfg[300], env_root[128], env_cur[128], env_id[48];
    char pid_arg[32];
    int n = 0;
    for (int i = 0; environ[i] && n < 248; i++)
        if (strncmp(environ[i], "LD_PRELOAD=", 11) && strncmp(environ[i], "TG_", 3))
            env[n++] = environ[i];
    snprintf(env_id, sizeof env_id, "TG_MOD_ID=head_gestures");
    snprintf(env_run, sizeof env_run, "TG_RUN_DIR=%s", g_run_dir);
    snprintf(env_cfg, sizeof env_cfg, "TG_CONFIG_FILE=%s", g_cfg_file);
    snprintf(env_root, sizeof env_root, "TG_RUN_ROOT=%s", TG_PATH_RUN);
    snprintf(env_cur, sizeof env_cur, "TG_CURRENT_DIR=%s", TG_PATH_CURRENT);
    env[n++] = env_id;
    env[n++] = env_run;
    env[n++] = env_cfg;
    env[n++] = env_root;
    env[n++] = env_cur;
    env[n] = NULL;

    snprintf(pid_arg, sizeof pid_arg, "%d", watch_pid);
    char *argv_start[] = { g_daemon_bin, (char *)cmd, (char *)"--watch-pid", pid_arg, NULL };
    char *argv_stop[]  = { g_daemon_bin, (char *)cmd, NULL };
    char **argv = watch_pid > 0 ? argv_start : argv_stop;

    pid_t pid = fork();
    if (pid == 0) {
        if (fork() != 0) _exit(0);
        setsid();
        int nul = open("/dev/null", O_RDWR);
        if (nul >= 0) { dup2(nul, 0); dup2(nul, 1); dup2(nul, 2); }
        for (int fd = 3; fd < 1024; fd++) close(fd);
        execve(g_daemon_bin, argv, env);
        _exit(127);
    }
    if (pid > 0) waitpid(pid, NULL, 0);
}

static int open_cmd_socket(void) {
    struct sockaddr_un a;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    if (snprintf(a.sun_path, sizeof a.sun_path, "%s", g_cmd_sock) >= (int)sizeof a.sun_path)
        return -1;
    unlink(g_cmd_sock);
    int fd = socket(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    if (bind(fd, (struct sockaddr *)&a, sizeof a) < 0) {
        close(fd);
        return -1;
    }
    chmod(g_cmd_sock, 0666);
    return fd;
}

static void publish_live_state(int conn, int armed, int rec, int vst, int muted, int analog,
                               int flight_s, int rec_s, int rec_seq, int rec_err, int rec_action,
                               int vst_seq, int vst_ok, int vst_open) {
    static char last[448];
    char buf[448], tmp[300];
    int n = snprintf(buf, sizeof buf,
                     "pid=%d\nconnected=%d\narmed=%d\nrec=%d\nvst=%d\nmuted=%d\nanalog=%d\nflight_s=%d\nrec_s=%d\nrec_seq=%d\nrec_err=%d\nrec_action=%d\nvst_seq=%d\nvst_ok=%d\nvst_open=%d\n",
                     (int)getpid(), conn, armed, rec, vst, muted, analog, flight_s, rec_s,
                     rec_seq, rec_err, rec_action, vst_seq, vst_ok, vst_open);
    if (n <= 0 || (size_t)n >= sizeof buf || !strcmp(buf, last)) return;
    snprintf(tmp, sizeof tmp, "%s.%d.tmp", g_live_state, (int)getpid());
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) return;
    ssize_t w = write(fd, buf, (size_t)n);
    close(fd);
    if (w == n && rename(tmp, g_live_state) == 0)
        memcpy(last, buf, (size_t)n + 1);
    else
        unlink(tmp);
}

static int read_auto_start(void) {
    char v[16];
    if (H->cfg_get(NULL, "auto_start", v, sizeof v) <= 0) return 1;
    return hg_parse_bool(v, 1);
}

static void *worker(void *arg) {
    (void)arg;
    int sock = open_cmd_socket();
    if (sock < 0) TG_LOG(H, TG_WARN, "cmd socket failed: %s", strerror(errno));

    /* Settle briefly so dji_glasses & core.hub are up before spawning the daemon */
    for (int i = 0; i < 12; i++) usleep(250000);
    resolve_dji_symbols();

    if (__atomic_load_n(&g_auto_start, __ATOMIC_RELAXED)) {
        TG_LOG(H, TG_INFO, "starting head_gestures_daemon (auto_start=1)");
        run_daemon_ctl("start", (int)getpid());
    }

    int64_t armed_since = 0, rec_since = 0;
    int last_flight_s = 0, was_armed = 0, was_rec = 0;

    for (;;) {
        /* Poll cmd socket for up to 250 ms */
        if (sock >= 0) {
            struct pollfd p = { sock, POLLIN, 0 };
            if (poll(&p, 1, 250) > 0 && (p.revents & POLLIN)) {
                char c;
                while (recv(sock, &c, 1, MSG_DONTWAIT) == 1) {
                    if (c == 'R') toggle_record();
                    else if (c == 'M') {
                        int m = !__atomic_load_n(&g_quick_mute, __ATOMIC_RELAXED);
                        __atomic_store_n(&g_quick_mute, m, __ATOMIC_RELAXED);
                        TG_LOG(H, TG_INFO, "gesture: Quick Mute %s", m ? "ON" : "OFF");
                    } else if (c == 'V') toggle_realview();
                    else if (c == 'C') open_console();
                }
            }
        } else {
            usleep(250000);
        }

        /* Handle live auto_start toggle */
        if (__atomic_exchange_n(&g_want_restart_check, 0, __ATOMIC_ACQUIRE)) {
            int want = __atomic_load_n(&g_auto_start, __ATOMIC_RELAXED);
            TG_LOG(H, TG_INFO, "auto_start changed to %d", want);
            run_daemon_ctl(want ? "start" : "stop", want ? (int)getpid() : 0);
        }

        /* Schedule safe EW status read on UI thread */
        if (g_display && !__atomic_load_n(&g_ui_pending, __ATOMIC_ACQUIRE)) {
            __atomic_store_n(&g_ui_pending, 1, __ATOMIC_RELEASE);
            if (g_display->ui_post(sample_ui_status, NULL) < 0)
                __atomic_store_n(&g_ui_pending, 0, __ATOMIC_RELEASE);
        }

        int conn = __atomic_load_n(&g_connected, __ATOMIC_RELAXED);
        int armed = __atomic_load_n(&g_armed, __ATOMIC_RELAXED);
        int rec = rec_active();
        int vst = vst_active();
        int muted = __atomic_load_n(&g_quick_mute, __ATOMIC_RELAXED);
        int analog = analog_active();
        int64_t now = mono_s();

        if (armed && !was_armed) armed_since = now;
        else if (!armed && was_armed && armed_since > 0) last_flight_s = (int)(now - armed_since);
        was_armed = armed;
        int flight_s = armed && armed_since > 0 ? (int)(now - armed_since) : last_flight_s;

        if (rec && !was_rec) rec_since = now;
        else if (!rec) rec_since = 0;
        was_rec = rec;
        int rec_s = rec && rec_since > 0 ? (int)(now - rec_since) : 0;

        publish_live_state(conn, armed, rec, vst, muted, analog, flight_s, rec_s,
                           g_rec_seq, g_rec_err, g_rec_action,
                           g_vst_seq, g_vst_ok, g_vst_open);
    }
    return NULL;
}

__attribute__((visibility("default")))
void tg_mod_changed(int what) {
    if (!(what & TG_CHANGED_CONFIG) || !__atomic_load_n(&g_active, __ATOMIC_ACQUIRE)) return;
    int a = read_auto_start();
    if (a != __atomic_exchange_n(&g_auto_start, a, __ATOMIC_RELAXED))
        __atomic_store_n(&g_want_restart_check, 1, __ATOMIC_RELEASE);
}

__attribute__((visibility("default")))
int tg_mod_init(const tg_host *host) {
    H = host;
    g_display = (const tg_display_api *)H->service_get(TG_SERVICE_DISPLAY, 2);

    char files[200];
    if (H->path(TG_PATH_KIND_FILES, NULL, files, sizeof files) < 0 ||
        H->path(TG_PATH_KIND_RUN, NULL, g_run_dir, sizeof g_run_dir) < 0 ||
        H->path(TG_PATH_KIND_CONFIG, NULL, g_cfg_file, sizeof g_cfg_file) < 0) {
        TG_LOG(H, TG_ERROR, "paths unavailable");
        return -1;
    }
    snprintf(g_daemon_bin, sizeof g_daemon_bin, "%s/bin/head_gestures_daemon", files);
    snprintf(g_cmd_sock, sizeof g_cmd_sock, "%s/%s", TG_PATH_RAM_TMP, HG_CMD_SOCK_NAME);
    snprintf(g_live_state, sizeof g_live_state, "%s/%s", TG_PATH_RAM_TMP, HG_LIVE_STATE_NAME);
    g_auto_start = read_auto_start();

    pthread_t th;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    int r = pthread_create(&th, &attr, worker, NULL);
    pthread_attr_destroy(&attr);
    if (r != 0) {
        TG_LOG(H, TG_ERROR, "worker thread failed");
        return -1;
    }
    __atomic_store_n(&g_active, 1, __ATOMIC_RELEASE);
    TG_LOG(H, TG_INFO, "head_gestures loaded (auto_start=%d)", g_auto_start);
    return 0;
}
