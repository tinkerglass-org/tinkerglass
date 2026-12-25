// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * imu.c — the hub's IMU provider: the goggles' head attitude (MCU, 100 Hz, no drone needed).
 *
 * The MCU has one on/off switch for its attitude stream, and the stream goes to one bus address
 * (test:3). It outlives whoever switched it on, and with nobody on test:3 every packet logs a
 * router error into /blackbox, so the stop is sent on every exit path. Rules (from PC Display,
 * where this was verified): start only if we got test:3; stop only what we started; nothing but
 * the two fixed payloads is ever sent to imu:2 (mcu.h); a manual stopper for recovery.
 *
 * Processes. The hub never loads DJI's bus framework: while the topic has subscribers, it runs
 * an IMU helper (the hub binary again, `--imu-helper`, fork + exec) that joins the bus, holds
 * test:3, sends the start and writes each packet to a pipe (fd 4) as a tg_hub_imu. The hub
 * stops it by closing the helper's control pipe (fd 3): the helper sends the stop and exits 0.
 * test:3 is held only while someone subscribes, so DJI's own liveview gets it back otherwise.
 *
 * Every way the stream can end, and who sends the stop:
 *   last subscriber unsubscribes or dies     hub closes the control pipe → helper
 *   the hub exits (session stop)             shutdown: control pipe, ≤ 1.5 s, else SIGKILL + stopper
 *   the hub dies (crash, SIGKILL)            helper: control pipe EOF and PR_SET_PDEATHSIG (own
 *                                            session, so a kill of the hub's group spares it)
 *   the helper dies or its stop is not ACKed hub runs the stopper (`-Z -f`, bounded)
 *   hub and helper both die                  the marker run/hub/imu_on (written before the first
 *                                            start, removed after an ACKed stop): the next hub
 *                                            start, and tgd at the end of the session, run the stopper
 *   by hand                                  `tinkerglass_hub -Z` (or `pcdisplay_bridge -Z`)
 *
 * Helper exit codes: 0 stopped (or never started), 3 not available (nothing was started),
 * 5 the stop was not acknowledged; anything else counts as a crash. After a failure the next
 * helper starts 2 s later, doubling up to 60 s while subscribers wait; a helper whose samples
 * flow resets that.
 *
 * Goggles 2's data layout has no media_service/media_player route. There the helper instead tails
 * the newest FlyCtrl blackbox file (/blackbox/gls_flyctrl/GFLY*.DAT), decodes its 0x4A4D records
 * (200 Hz gyro/accel/quaternion; OpenDJI issue 84) and publishes every second sample on the same
 * 100 Hz TG_HUB_TOPIC_IMU contract. It holds one fg_pm runtime-PM reference while subscribed so
 * the M7/ICC does not suspend after ~300 s.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "hub.h"
#include "mcu.h"

#define HELPER_CTL 3                 /* helper: read end of the control pipe (EOF = stop) */
#define HELPER_OUT 4                 /* helper: write end of the sample pipe */
#define PKT_LEN 26                   /* Glass 0x15/0x32: f32 w,x,y,z; u32 t_us; u32 0; u16 rate */
#define HELPER_EXIT_MS 1500          /* a helper's stop: poll (100 ms) + one ACKed send (300 ms) */
#define RETRY_MIN_MS 2000             /* a helper that failed: the next one after this, doubling */
#define RETRY_MAX_MS 60000           /* ... up to this; back to the minimum once samples flow */
#define STATS_MS 60000
#define GFLY_RECORD_LEN 512          /* upper bound for resyncing a damaged frame header */
#define GFLY_FAST_TYPE 0x4A4Du       /* 88-byte payload: gyro/accel, temperature, w,x,y,z */
#define GFLY_TICKS_PER_S 3840000ull
#define GFLY_SCAN_MS 250

static uint64_t now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000u + (uint64_t)ts.tv_nsec / 1000u;
}

static void marker_path(char *p, size_t n) { tgc_join(p, n, TG_PATH_RUN, TG_FILE_HUB_IMU_ON); }

/* ==== the helper process (fresh exec of the hub binary) ==================== */

static volatile sig_atomic_t h_exit;
static volatile uint64_t h_last_us;          /* last good packet (or the last start) */
static volatile uint32_t h_count, h_bad;
static int h_started;                        /* a start went out: we owe a stop */

static void h_sig(int sig) { (void)sig; h_exit = 1; }

/* Framework thread (device) / fake feeder thread (host). */
static void on_packet(const uint8_t *d, uint32_t len) {
    if (len < PKT_LEN) { h_bad++; return; }
    tg_hub_imu s;
    float q[4];
    uint16_t rate;
    memcpy(q, d, sizeof q);
    float n = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
    if (!(n > 0.9f && n < 1.1f)) { h_bad++; return; }            /* also rejects NaN */
    s.w = q[0]; s.x = q[1]; s.y = q[2]; s.z = q[3];
    memcpy(&s.mcu_t_us, d + 16, 4);
    memcpy(&rate, d + 24, 2);
    s.rate_hz = rate;
    s.t_us = now_us();
    h_last_us = s.t_us;
    h_count++;
    /* non-blocking: a stalled hub costs samples, never the framework's thread */
    if (write(HELPER_OUT, &s, sizeof s) < 0 && errno == EPIPE) h_exit = 1;
}

/* Goggles 2's data layout has no media_service/media_player route; the IMU is in GFLY logs. */
static int layout_data(void) {
#ifdef TG_LAYOUT_DATA
    return 1;
#else
    return 0;
#endif
}

/* ---- Goggles 2 GFLY tailer (helper process) ------------------------------------------------ */

/** Hold/release the fg_pm runtime-PM reference that keeps M7/ICC (and GFLY) alive past ~300 s. */
static int g2_fg_pm_hold(char *orig, size_t origsz) {
    char p[TGC_PATH_MAX];
    tgc_path(p, sizeof p, TG_PATH_FG_PM_CONTROL);
    long n = tgc_read(p, orig, (size_t)origsz);
    if (n <= 0) orig[0] = 0;
    else orig[n >= (long)origsz ? origsz - 1 : (size_t)n] = 0;
    int fd = open(p, O_WRONLY | O_TRUNC | O_CLOEXEC);
    if (fd < 0) return -1;
    ssize_t w = write(fd, "on\n", 3);
    close(fd);
    return w == 3 ? 0 : -1;
}

static void g2_fg_pm_release(const char *orig) {
    char p[TGC_PATH_MAX], buf[32];
    tgc_path(p, sizeof p, TG_PATH_FG_PM_CONTROL);
    const char *v = orig && orig[0] ? orig : "auto\n";
    char tmp[32];
    snprintf(tmp, sizeof tmp, "%s", v);
    char *nl = strchr(tmp, '\n');
    if (nl) *nl = 0;
    if (!tmp[0]) snprintf(tmp, sizeof tmp, "auto");
    int len = snprintf(buf, sizeof buf, "%s\n", tmp);
    int fd = open(p, O_WRONLY | O_TRUNC | O_CLOEXEC);
    if (fd < 0) return;
    ssize_t w = write(fd, buf, (size_t)len);
    close(fd);
    if (w == len) tgc_log('I', "hub.imu", "released fg_pm runtime reference (%s)", tmp);
}

static int gfly_latest(char *out, size_t n) {
    char dir[TGC_PATH_MAX];
    tgc_path(dir, sizeof dir, TG_PATH_GFLY_DIR);
    DIR *d = opendir(dir);
    if (!d) return -1;
    unsigned long best = 0;
    int found = 0;
    char name[256] = "";
    for (struct dirent *e; (e = readdir(d)); ) {
        if (strncmp(e->d_name, "GFLY", 4) || !strstr(e->d_name, ".DAT")) continue;
        char *end = NULL;
        unsigned long num = strtoul(e->d_name + 4, &end, 10);
        if (end == e->d_name + 4) continue;
        if (!found || num >= best) {
            best = num;
            snprintf(name, sizeof name, "%s", e->d_name);
            found = 1;
        }
    }
    closedir(d);
    if (!found) return -1;
    snprintf(out, n, "%s/%s", dir, name);
    return 0;
}

/** Parse all complete GFLY frames in acc[0..*n) and publish every second 0x4A4D sample. */
static void g2_drain(int fd, uint8_t *acc, size_t *n, size_t cap, uint32_t *parity) {
    int progressed = 1;
    while (progressed && !h_exit) {
        progressed = 0;
        if (*n < cap) {
            ssize_t r = read(fd, acc + *n, cap - *n);
            if (r > 0) { *n += (size_t)r; progressed = 1; }
        }
        while (*n) {
            size_t skip = 0;
            while (skip < *n && acc[skip] != 0x55) skip++;
            if (skip) {
                memmove(acc, acc + skip, *n - skip);
                *n -= skip;
                progressed = 1;
                if (!*n) break;
            }
            if (*n < 4) break;
            size_t len = (size_t)acc[1] | ((size_t)acc[2] << 8);
            if (len < 12 || len > GFLY_RECORD_LEN) {
                memmove(acc, acc + 1, *n - 1);
                (*n)--;
                progressed = 1;
                continue;
            }
            if (*n < len) {
                if (cap >= len) {
                    ssize_t r = read(fd, acc + *n, (cap - *n < len - *n) ? cap - *n : len - *n);
                    if (r > 0) { *n += (size_t)r; progressed = 1; continue; }
                }
                break;
            }
            uint16_t type = (uint16_t)(acc[4] | ((uint16_t)acc[5] << 8));
            if (type == GFLY_FAST_TYPE && len >= 100) {
                uint32_t tick = (uint32_t)acc[6] | ((uint32_t)acc[7] << 8) |
                                ((uint32_t)acc[8] << 16) | ((uint32_t)acc[9] << 24);
                uint8_t key = (uint8_t)(tick & 0xffu), qb[16];
                for (int i = 0; i < 16; i++) qb[i] = acc[10 + 54 + i] ^ key;
                tg_hub_imu s;
                memcpy(&s.w, qb, 4);
                memcpy(&s.x, qb + 4, 4);
                memcpy(&s.y, qb + 8, 4);
                memcpy(&s.z, qb + 12, 4);
                float norm = s.w * s.w + s.x * s.x + s.y * s.y + s.z * s.z;
                if (norm > 0.9f && norm < 1.1f) {
                    if (((*parity)++ & 1u) == 0) {
                        s.mcu_t_us = (uint32_t)((uint64_t)tick * 1000000ull / GFLY_TICKS_PER_S);
                        s.rate_hz = 100;
                        s.t_us = now_us();
                        h_last_us = s.t_us;
                        h_count++;
                        if (write(HELPER_OUT, &s, sizeof s) < 0 && errno == EPIPE) h_exit = 1;
                    }
                } else h_bad++;
            }
            memmove(acc, acc + len, *n - len);
            *n -= len;
            progressed = 1;
        }
    }
}

static int g2_gfly_helper(void) {
    char path[TGC_PATH_MAX] = "", cur[TGC_PATH_MAX] = "";
    if (gfly_latest(path, sizeof path) < 0) {
        tgc_log('W', "hub.imu", "Goggles 2 GFLY files are not readable under %s", TG_PATH_GFLY_DIR);
        return 3;
    }
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        tgc_log('W', "hub.imu", "cannot open Goggles 2 GFLY file %s: %s", path, strerror(errno));
        return 3;
    }
    lseek(fd, 0, SEEK_END);              /* only new records while subscribed */
    snprintf(cur, sizeof cur, "%s", path);
    char pm_orig[32] = "";
    int pm_held = g2_fg_pm_hold(pm_orig, sizeof pm_orig) == 0;
    if (pm_held) tgc_log('I', "hub.imu", "Goggles 2: holding fg_pm runtime reference for GFLY");
    else {
        char pm_path[TGC_PATH_MAX];
        tgc_path(pm_path, sizeof pm_path, TG_PATH_FG_PM_CONTROL);
        if (tgc_exists(pm_path)) tgc_log('W', "hub.imu", "Goggles 2: cannot hold fg_pm runtime reference; GFLY may stop after ~300 s");
    }

    signal(SIGPIPE, SIG_IGN);
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = h_sig;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);
    fcntl(HELPER_OUT, F_SETFL, fcntl(HELPER_OUT, F_GETFL) | O_NONBLOCK);

    uint8_t acc[16384];
    size_t nacc = 0;
    uint32_t parity = 0;
    int64_t last_scan = 0;
    tgc_log('I', "hub.imu", "Goggles 2: tailing %s", cur);
    while (!h_exit && getppid() != 1) {
        struct pollfd p = { HELPER_CTL, POLLIN, 0 };
        int r = poll(&p, 1, 10);
        if (r > 0) {
            char c;
            if (read(HELPER_CTL, &c, 1) <= 0 || (p.revents & (POLLHUP | POLLERR | POLLNVAL))) break;
        }
        int64_t now = tgc_mono_ms();
        if (now - last_scan >= GFLY_SCAN_MS) {
            last_scan = now;
            char latest[TGC_PATH_MAX];
            if (gfly_latest(latest, sizeof latest) == 0 && strcmp(latest, cur) != 0) {
                int nf = open(latest, O_RDONLY | O_CLOEXEC);
                if (nf >= 0) {
                    close(fd);
                    fd = nf;
                    snprintf(cur, sizeof cur, "%s", latest);
                    nacc = 0;
                    parity = 0;
                    tgc_log('I', "hub.imu", "Goggles 2: switched GFLY file to %s", cur);
                }
            }
        }
        g2_drain(fd, acc, &nacc, sizeof acc, &parity);
    }
    close(fd);
    if (pm_held) g2_fg_pm_release(pm_orig);
    return 0;
}

static void h_start(void) {
    if (!h_started) {
        /* before the first start: if this process and the hub both die, the next hub (or tgd
         * at the end of the session) finds it and sends the stop */
        char p[TGC_PATH_MAX], v[32];
        marker_path(p, sizeof p);
        snprintf(v, sizeof v, "helper %d\n", (int)getpid());
        if (tgc_write_str(p, v) < 0) tgc_log('W', "hub.imu", "cannot write %s: %s", p, strerror(errno));
    }
    h_started = 1;
    mcu_attitude(1);
    h_last_us = now_us();                    /* grace: the first packet takes a while */
}

/* Every 100 ms. A silent stream is started again: normal once at startup (the first start is
 * ACKed, but packets reach a freshly created test:3 client only after ~1 s) and after an MCU
 * reset. */
static void h_tick(void) {
    static uint64_t last_try, last_log;
    static uint32_t last_count;
    uint64_t t = now_us();
    if (t - h_last_us > 1000000 && t - last_try > 3000000) {
        last_try = t;
        h_start();
    }
    if (!last_log) last_log = t;
    if (t - last_log >= STATS_MS * 1000ull) {
        tgc_log('I', "hub.imu", "MCU attitude: %u packets in %d s, %u rejected", h_count - last_count,
                STATS_MS / 1000, h_bad);
        last_log = t;
        last_count = h_count;
    }
}

int imu_helper_main(void) {
    prctl(PR_SET_PDEATHSIG, SIGTERM);        /* the hub died: stop */
    if (getppid() == 1) return 0;            /* it is gone already: start nothing */
    if (layout_data()) return g2_gfly_helper();
    setsid();                                /* a kill of the hub's process group spares us */
    signal(SIGPIPE, SIG_IGN);
    fcntl(HELPER_OUT, F_SETFL, fcntl(HELPER_OUT, F_GETFL) | O_NONBLOCK);
    if (mcu_open() < 0 || mcu_listen(on_packet) < 0) return 3;
    struct sigaction sa;                     /* after the framework's init (it installs its own) */
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = h_sig;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);
    h_start();
    while (!h_exit && getppid() != 1) {
        struct pollfd p = { HELPER_CTL, POLLIN, 0 };
        int r = poll(&p, 1, 100);
        if (r > 0) {
            char c;
            if (read(HELPER_CTL, &c, 1) <= 0 || (p.revents & (POLLHUP | POLLERR | POLLNVAL))) break;
        }
        h_tick();
    }
    if (!h_started) return 0;
    if (mcu_attitude(0) < 0) return 5;
    char p[TGC_PATH_MAX];
    marker_path(p, sizeof p);
    unlink(p);
    return 0;
}

/* ==== the stopper: `tinkerglass_hub -Z [-f]` ================================== */

/* Recovery by hand and the hub's own stopper. Without -f it leaves the stream alone while a
 * hub runs: that hub owns it and stops it itself (a stop from outside would break its clients). */
int imu_stop_cli(int force) {
    if (layout_data()) {
        fprintf(stderr, "[tinkerglass] hub: Goggles 2 uses the GFLY provider; no MCU attitude stop to send\n");
        return 0;
    }
    char p[TGC_PATH_MAX], pid[16] = "?";
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_HUB_LOCK);
    int lk = force ? -1 : open(p, O_RDONLY | O_CLOEXEC);
    if (lk >= 0) {
        int busy = flock(lk, LOCK_SH | LOCK_NB) < 0 && errno == EWOULDBLOCK;
        if (busy) {
            ssize_t n = read(lk, pid, sizeof pid - 1);
            pid[n > 0 ? n : 0] = 0;
            pid[strcspn(pid, "\n")] = 0;
        }
        close(lk);
        if (busy) {
            fprintf(stderr, "[tinkerglass] hub: MCU attitude stream belongs to the running hub (pid %s), "
                            "which stops it itself; not sent (-f sends it anyway)\n", pid);
            return 0;
        }
    }
    signal(SIGPIPE, SIG_IGN);
    if (mcu_open() < 0) {
        fprintf(stderr, "[tinkerglass] hub: MCU attitude stop not sent: no bus\n");
        return 1;
    }
    int r = mcu_attitude(0);
    if (r == 0) {
        marker_path(p, sizeof p);
        unlink(p);
    }
    fprintf(stderr, "[tinkerglass] hub: MCU attitude stop -> imu:2: %s\n", r == 0 ? "acknowledged" : "no acknowledgement");
    return r == 0 ? 0 : 1;
}

/* ==== the provider (in the hub process) ==================================== */

static pid_t g_helper, g_stopper;
static int g_ctl = -1;                       /* helper's control pipe; closing it = stop */
static int g_smp = -1;                       /* helper's samples */
static int g_wanted;
static int g_g2;                            /* data layout: GFLY tailer instead of the MCU bus */
static int g_asked;                          /* we closed the control pipe: the exit is ordered */
static int64_t g_next_spawn, g_stopper_deadline, g_helper_since;
static uint32_t g_published;
static long g_retry_ms = RETRY_MIN_MS;

/* the next helper after a failure: later each time it fails again */
static int64_t retry_at(int64_t now) {
    int64_t at = now + g_retry_ms;
    g_retry_ms = g_retry_ms * 2 > RETRY_MAX_MS ? RETRY_MAX_MS : g_retry_ms * 2;
    return at;
}

static int64_t now_ms(void) { return tgc_mono_ms(); }

/* fork + exec of the hub binary. With fds, they become 3 (control) and 4 (samples). Every
 * other fd of the hub is close-on-exec. */
static pid_t spawn_self(const char *a1, const char *a2, int ctl_r, int smp_w) {
    pid_t pid = fork();
    if (pid != 0) return pid;
    if (ctl_r >= 0) {
        int a = fcntl(ctl_r, F_DUPFD, 10), b = fcntl(smp_w, F_DUPFD, 10);
        if (a < 0 || b < 0 || dup2(a, HELPER_CTL) < 0 || dup2(b, HELPER_OUT) < 0) _exit(126);
        close(a);
        close(b);
    }
    execl(HUB_SELF, "tinkerglass_hub", a1, a2, (char *)NULL);
    _exit(127);
}

static void run_stopper(const char *why) {
    if (g_g2 || g_stopper > 0) return;
    tgc_log('W', "hub.imu", "%s: sending the MCU attitude stop", why);
    g_stopper = spawn_self("-Z", "-f", -1, -1);
    if (g_stopper < 0) {
        tgc_log('E', "hub.imu", "stopper: fork failed: %s; run tinkerglass_hub -Z by hand", strerror(errno));
        g_stopper = 0;
        return;
    }
    g_stopper_deadline = now_ms() + TG_LIMIT_HUB_STOPPER_MS;
}

static void reap_stopper(int block) {
    if (g_stopper <= 0) return;
    for (;;) {
        int st;
        pid_t r = waitpid(g_stopper, &st, WNOHANG);
        if (r == g_stopper) {
            int ok = WIFEXITED(st) && WEXITSTATUS(st) == 0;
            tgc_log(ok ? 'I' : 'W', "hub.imu", "stopper %s", ok ? "done" : "failed: run tinkerglass_hub -Z by hand");
            g_stopper = 0;
            return;
        }
        if (now_ms() >= g_stopper_deadline) {
            kill(g_stopper, SIGKILL);
            waitpid(g_stopper, NULL, 0);
            tgc_log('E', "hub.imu", "stopper hung, killed: run tinkerglass_hub -Z by hand");
            g_stopper = 0;
            return;
        }
        if (!block) return;
        tgc_sleep_ms(20);
    }
}

static void close_pipes(void) {
    if (g_ctl >= 0) { close(g_ctl); g_ctl = -1; }
    if (g_smp >= 0) { close(g_smp); g_smp = -1; }
}

/* The helper is gone (status from waitpid). In normal operation (not shutting down) also
 * tells the subscribers and schedules the next attempt. Returns 1 if a stop is owed. */
static int helper_gone(int st, int shutting_down) {
    int64_t now = now_ms();
    int code = WIFEXITED(st) ? WEXITSTATUS(st) : -1;
    double ran = (double)(now - g_helper_since) / 1000.0;
    g_helper = 0;
    close_pipes();
    if (code == 0) {
        tgc_log('I', "hub.imu", "%s done after %.1f s (%u samples)", g_g2 ? "GFLY tailer" : "helper", ran, g_published);
        /* asked to stop and wanted again since: at once; ended by itself: after a pause */
        g_next_spawn = g_asked ? 0 : retry_at(now);
        return 0;
    }
    if (code == 3) {
        tgc_log('W', "hub.imu", "%s not available now%s",
                g_g2 ? "Goggles 2 GFLY" : "MCU stream", g_wanted ? "; retrying while subscribed" : "");
        if (!shutting_down) hub_event(TG_HUB_TOPIC_IMU, TG_HUB_E_UNAVAILABLE);
        g_next_spawn = retry_at(now);
        return 0;
    }
    if (WIFSIGNALED(st)) tgc_log('E', "hub.imu", "helper killed by signal %d after %.1f s", WTERMSIG(st), ran);
    else tgc_log('E', "hub.imu", "helper exited with %d after %.1f s", code, ran);
    if (!shutting_down) hub_event(TG_HUB_TOPIC_IMU, TG_HUB_E_FAILED);
    g_next_spawn = retry_at(now);
    return g_g2 ? 0 : 1;
}

static void spawn_helper(void) {
    int ctl[2], smp[2];
    if (pipe2(ctl, O_CLOEXEC) < 0) return;
    if (pipe2(smp, O_CLOEXEC) < 0) { close(ctl[0]); close(ctl[1]); return; }
    pid_t pid = spawn_self("--imu-helper", NULL, ctl[0], smp[1]);
    close(ctl[0]);
    close(smp[1]);
    if (pid < 0) {
        tgc_log('E', "hub.imu", "helper: fork failed: %s", strerror(errno));
        close(ctl[1]);
        close(smp[0]);
        g_next_spawn = retry_at(now_ms());
        return;
    }
    g_helper = pid;
    g_asked = 0;
    g_helper_since = now_ms();
    g_ctl = ctl[1];
    g_smp = smp[0];
    g_published = 0;
    fcntl(g_smp, F_SETFL, fcntl(g_smp, F_GETFL) | O_NONBLOCK);
    tgc_log('I', "hub.imu", "helper pid %d: %s", (int)pid, g_g2 ? "tailing Goggles 2 GFLY" : "starting the MCU stream");
}

static void imu_init(void) {
    if (layout_data()) return;               /* GFLY has no MCU marker to clean up */
    char p[TGC_PATH_MAX];
    marker_path(p, sizeof p);
    if (tgc_exists(p)) run_stopper("an earlier helper may have left the MCU stream on");
}

static void imu_start(void) {
    g_wanted = 1;
    g_g2 = layout_data();
    g_retry_ms = RETRY_MIN_MS;
}

static void imu_stop(void) {
    g_wanted = 0;
    if (g_ctl >= 0) {
        close(g_ctl);                        /* the helper is done and exits */
        g_ctl = -1;
        g_asked = 1;
        tgc_log('I', "hub.imu", "no subscribers: stopping the %s", g_g2 ? "GFLY tailer" : "MCU stream");
    }
}

static int imu_fd(void) { return g_smp; }

static void imu_readable(void) {
    tg_hub_imu s;
    for (;;) {
        ssize_t n = read(g_smp, &s, sizeof s);
        if (n == (ssize_t)sizeof s) {
            if (!g_published++) g_retry_ms = RETRY_MIN_MS;   /* it works: retries start short again */
            hub_publish(TG_HUB_TOPIC_IMU, &s, sizeof s);
            continue;
        }
        if (n == 0) { close(g_smp); g_smp = -1; }   /* helper exiting; tick reaps it */
        break;
    }
}

static void imu_tick(int64_t now) {
    reap_stopper(0);
    if (g_helper > 0) {
        int st;
        if (waitpid(g_helper, &st, WNOHANG) == g_helper && helper_gone(st, 0))
            run_stopper("the helper ended without a confirmed stop");
    }
    /* never a new helper while the old one or a stopper still runs: a late stop would end the
     * new stream */
    if (g_wanted && !g_helper && !g_stopper && now >= g_next_spawn) spawn_helper();
}

static void imu_shutdown(void) {
    g_wanted = 0;
    if (g_ctl >= 0) { close(g_ctl); g_ctl = -1; g_asked = 1; }
    int owe = 0;
    if (g_helper > 0) {
        int64_t end = now_ms() + HELPER_EXIT_MS;
        for (;;) {
            if (g_smp >= 0) { char b[512]; while (read(g_smp, b, sizeof b) > 0) {} }
            int st;
            if (waitpid(g_helper, &st, WNOHANG) == g_helper) { owe = helper_gone(st, 1); break; }
            if (now_ms() >= end) {
                tgc_log('E', "hub.imu", "helper did not stop in %d ms, killing it", HELPER_EXIT_MS);
                kill(g_helper, SIGKILL);
                waitpid(g_helper, NULL, 0);
                g_helper = 0;
                close_pipes();
                owe = 1;
                break;
            }
            tgc_sleep_ms(20);
        }
    }
    if (owe && !g_g2) run_stopper("the helper ended without a confirmed stop");
    if (!g_g2) reap_stopper(1);
}

const hub_provider hub_imu = {
    .name = "imu",
    .topic = TG_HUB_TOPIC_IMU,
    .init = imu_init,
    .start = imu_start,
    .stop = imu_stop,
    .fd = imu_fd,
    .readable = imu_readable,
    .tick = imu_tick,
    .shutdown = imu_shutdown,
};
