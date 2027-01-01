// SPDX-License-Identifier: AGPL-3.0-or-later
/* capture_pigeon.c: the Goggles 2 (zv900) receiver, in place of view/radio.c and view/load.c (TG_RECEIVER_LAYOUT 2). It gives the
 * same interface (view/radio.h, view/load.h), so view.c and the decoder are the ones of the other goggles.
 *
 * The G2's radio die ("Pigeon", USB 2ca3:5002) is not a Sparrow2: it has a processor of its own, which takes the FM
 * discriminator's output from its receiver's samples and sends it over USB bulk interface 10.
 * The staged script owns bringing up the sender and returning the radio to DJI.
 *
 * The transport (interface, endpoint, the stream's format) is that of LAP87/OpenDJI sdr/pigeon_sdr_daemon.c, MIT License,
 * Copyright (c) 2026 LAP87 (view/LICENSE.OpenDJI).
 *
 * Neither FM-S8 (frequency) nor PRW1 (decoded rows) measures signal level.
 * A digital shift tier has no calibrated mapping to receiver gain in dB.
 * The NF side file requests a tune. Only video sync proves reception. */
#include "gen/tg_analog_contract.h"
#include "view/radio.h"
#if TG_RECEIVER_LAYOUT == 2
#include "view/load.h"
#include "pigeon/transport.h"
#define TG_PIGEON_PHASE_NEON 1
#include "view/pigeon_stream.h"
#include "view/pigeon_repeat.h"
#include "tg_contract.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/usbdevice_fs.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <signal.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <sys/wait.h>
#include <string.h>
#include <sys/ioctl.h>
#include <time.h>
#include <unistd.h>

_Static_assert(RADIO_RATE == PIGEON_RATE, "the decoder is set up for RADIO_RATE");

#define VID      0x2ca3
#define PID      0x5002
#define IFACE    10
#define EP_IN    0x8b
#define URBS     32
#define URB_SIZE 15360u                 /* 1 ms of FM-S8, as in OpenDJI */
#define PHASE_BLOCK 5120u               /* bound the decoder's work at each call */
_Static_assert(URB_SIZE % PHASE_BLOCK == 0 && PHASE_BLOCK + sizeof(struct iqp_frame_hdr) <= RADIO_FRAME,
               "Pigeon phase blocks must fit the decoder");
#define RING     256u                   /* frames the decoder may lag behind */
#define SILENT_MS 1000                  /* no samples for so long: the stream has ended */

static struct {
    int fd;
    struct usbdevfs_urb urb[URBS];
    uint8_t *buf;
    radio_frame_t *ring; unsigned wr, rd;
    pthread_t th; int running;
    int pending_nf, draining;           /* drain old data until the sender acknowledges */
    int stop;                           /* atomic */
    pthread_mutex_t mu; pthread_cond_t cv;
    radio_stats_t st;
    int format;
    pr_probe probe;
    pigeon_clock_t clock;
    pigeon_history_t history;
    uint64_t report_us;
    unsigned stale, delivered;
    uint16_t seq;
    uint8_t phase;
} R = { .fd = -1, .mu = PTHREAD_MUTEX_INITIALIZER };

uint64_t now_us(void) {
    struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000000u + (uint64_t)t.tv_nsec / 1000u;
}

/* ---- the device ---- */
static long sysfs_num(const char *dev, const char *file, int base) {
    char p[300], b[32];
    snprintf(p, sizeof p, TG_PATH_USB_SYSFS "/%s/%s", dev, file);
    const int fd = open(p, O_RDONLY | O_CLOEXEC);
    const ssize_t n = fd >= 0 ? read(fd, b, sizeof b - 1) : -1;
    if (fd >= 0) close(fd);
    if (n <= 0) return -1;
    b[n] = 0;
    return strtol(b, NULL, base);
}

static void unbind_iface(const char *dev, unsigned iface) {
    char ifname[64], unbind[128];
    snprintf(ifname, sizeof ifname, "%s:1.%u", dev, iface);
    snprintf(unbind, sizeof unbind, TG_PATH_USB_SYSFS "/%s/driver/unbind", ifname);
    int fd = open(unbind, O_WRONLY | O_CLOEXEC);
    if (fd >= 0) { write(fd, ifname, strlen(ifname)); close(fd); }
}

/* The die, its interface 10 ours. The descriptor, or -1 and why not */
static int attach(const char **why) {
    *why = "the Pigeon die is not on USB";
    DIR *dir = opendir(TG_PATH_USB_SYSFS);
    if (!dir) return -1;
    char path[64] = "", devname[64] = "";
    for (struct dirent *e; !path[0] && (e = readdir(dir));) {
        if (e->d_name[0] == '.' || strchr(e->d_name, ':')) continue;
        if (sysfs_num(e->d_name, "idVendor", 16) != VID || sysfs_num(e->d_name, "idProduct", 16) != PID) continue;
        snprintf(devname, sizeof devname, "%s", e->d_name);
        snprintf(path, sizeof path, TG_PATH_USB_NODES "/%03ld/%03ld", sysfs_num(e->d_name, "busnum", 10),
                 sysfs_num(e->d_name, "devnum", 10));
    }
    closedir(dir);
    if (!path[0]) return -1;
    unbind_iface(devname, IFACE);
    const int fd = open(path, O_RDWR | O_CLOEXEC);
    unsigned iface = IFACE;
    if (fd >= 0 && ioctl(fd, USBDEVFS_CLAIMINTERFACE, &iface) == 0) return fd;
    *why = strerror(errno);
    if (fd >= 0) close(fd);
    return -1;
}

static int queue_urb(int fd, struct usbdevfs_urb *u, void *buf) {
    memset(u, 0, sizeof *u);
    u->type = USBDEVFS_URB_TYPE_BULK;
    u->endpoint = EP_IN;
    u->buffer = buf;
    u->buffer_length = URB_SIZE;
    return ioctl(fd, USBDEVFS_SUBMITURB, u);
}

/* A single stale USB batch is not proof of a running sender. Use a private
 * queue here because the service probes before opening the decode stream. */
static int pigeon_subclass42(void) {
    DIR *dir = opendir(TG_PATH_USB_SYSFS);
    if (!dir) return 0;
    for (struct dirent *e; (e = readdir(dir));) {
        if (e->d_name[0] == '.' || !strchr(e->d_name, ':')) continue;
        if (sysfs_num(e->d_name, "bInterfaceClass", 16) != 0xff) continue;
        if (sysfs_num(e->d_name, "bInterfaceSubClass", 16) != 0x42) continue;
        if (sysfs_num(e->d_name, "bInterfaceProtocol", 16) != 0x01) continue;
        char parent[256];
        const char *colon = strrchr(e->d_name, ':');
        if (!colon) continue;
        snprintf(parent, sizeof parent, "%.*s", (int)(colon - e->d_name), e->d_name);
        if (sysfs_num(parent, "idVendor", 16) == VID && sysfs_num(parent, "idProduct", 16) == PID) {
            closedir(dir); return 1;
        }
    }
    closedir(dir);
    return 0;
}

static int sends(int ms) {
    if (!pigeon_subclass42()) return 0;
    const char *why;
    const int fd = attach(&why);
    if (fd < 0) return 0;
    enum { MIN_BYTES = 128 * 1024, COUNT = 20 };
    struct usbdevfs_urb probes[COUNT];
    uint8_t *buf = malloc(COUNT * URB_SIZE);
    pr_probe probe = {0};
    pr_receiver *pulses = NULL;
    int active = 0;
    unsigned bytes = 0, queued = 0;
    const uint64_t until = now_us() + (uint64_t)ms * 1000;
    while (buf && queued < COUNT && !queue_urb(fd, &probes[queued], buf + queued * URB_SIZE)) queued++;
    for (unsigned i = 0; i < queued && !active;) {
        uint64_t t = now_us();
        if (t >= until) break;
        struct usbdevfs_urb *u = NULL;
        if (ioctl(fd, USBDEVFS_REAPURBNDELAY, &u) < 0) {
            if (errno == EINTR) continue;
            if (errno != EAGAIN) break;
            struct pollfd waiter = { fd, POLLOUT, 0 };
            if (poll(&waiter, 1, (int)((until - t + 999) / 1000)) < 0 && errno != EINTR) break;
            continue;
        }
        if (u != &probes[i] || u->status || (unsigned)u->actual_length > URB_SIZE) break;
        unsigned prior = probe.kind ? 0 : probe.size;
        unsigned n = (unsigned)u->actual_length;
        int kind = pr_identify(&probe, u->buffer, n);
        if (kind == PR_BAD) break;
        bytes += n;
        if (kind == PR_ROWS) {
            /* A single 6 ms write can contain many good row pairs.
             * Demand two distinct input batches, even during idle. */
            if (!pulses && !(pulses = calloc(1, sizeof *pulses))) break;
            if (prior) pr_receive(pulses, probe.prefix, prior, NULL, NULL);
            pr_receive(pulses, u->buffer, n, NULL, NULL);
            active = pulses->batches > pulses->holes + 1;
        } else if (kind == PR_RAW) active = bytes >= MIN_BYTES;
        i++;
    }
    close(fd);
    free(buf);
    free(pulses);
    return active;
}

/* ---- tmpfs staging: the script requires tmpfs for safety (power cycle = stock) ---- */

/* Check whether `path` is the exact mountpoint of a tmpfs.
 * Match format: "tmpfs <path> tmpfs " — same as pigeon_ondevice.sh line 74. */
static int is_path_tmpfs(const char *path) {
    struct statfs fs;
    if (statfs(path, &fs) || fs.f_type != 0x01021994 /* TMPFS_MAGIC */) return 0;
    FILE *f = fopen("/proc/mounts", "r");
    if (!f) return 0;
    char expect[256];
    int n = snprintf(expect, sizeof expect, "tmpfs %s tmpfs ", path);
    if (n < 0 || (size_t)n >= sizeof expect) { fclose(f); return 0; }
    char line[512];
    int yes = 0;
    while (fgets(line, sizeof line, f))
        if (strncmp(line, expect, (size_t)n) == 0) { yes = 1; break; }
    fclose(f);
    return yes;
}

/* ---- load.h: the die, started on-device if staged ---- */
static int pigeon_on_usb(void) {
    DIR *dir = opendir(TG_PATH_USB_SYSFS);
    if (!dir) return 0;
    int found = 0;
    for (struct dirent *e; !found && (e = readdir(dir));) {
        if (e->d_name[0] == '.' || strchr(e->d_name, ':')) continue;
        if (sysfs_num(e->d_name, "idVendor", 16) == VID && sysfs_num(e->d_name, "idProduct", 16) == PID) found = 1;
    }
    closedir(dir);
    return found;
}

enum pigeon_action { START_RECEIVER, VERIFY_RECEIVER, TUNE_RECEIVER, RESTORE_STOCK, VERIFY_NF };
static int run_pigeon(enum pigeon_action action, int nf) {
    static const char *const args[] = { NULL, "--verify-running", "--tune", "--restore", "--verify-nf" };
    static const char *const names[] = { "starting Pigeon", "verifying sender", "requesting Pigeon NF", "returning to DJI", "checking sender NF" };
    if (!is_path_tmpfs(PIGEON_STAGE)) {
        fprintf(stderr, "radio: missing dedicated Pigeon RAM stage\n");
        return -1;
    }
    const char *script = PIGEON_STAGE "/pigeon_ondevice.sh";
    char code[16];
    snprintf(code, sizeof code, "%d", nf);
    if (access(script, X_OK) != 0) {
        fprintf(stderr, "radio: bringup script not found: %s\n", script);
        return -1;
    }
    if (action != RESTORE_STOCK && access(PIGEON_STAGE "/receiver.sha256", R_OK) != 0) {
        fprintf(stderr, "radio: receiver receipt missing, restage the verified build\n");
        return -1;
    }
    const char *op = names[action];
    fprintf(stderr, "radio: %s via %s\n", op, script); fflush(stderr);
    int rc = -1;
    pid_t pid = fork();
    if (pid == 0) {
        /* child: clear LD_PRELOAD so the shell and its children run clean */
        unsetenv("LD_PRELOAD");
        const char *mode = args[action];
        execl("/system/bin/sh", "sh", script, mode, nf > 0 ? code : (char *)NULL, (char *)NULL);
        _exit(127);
    } else if (pid > 0) {
        int st = 0;
        while (waitpid(pid, &st, 0) < 0) if (errno != EINTR) return -1;
        rc = WIFEXITED(st) ? WEXITSTATUS(st) : -1;
    }
    if (rc == 11 || rc == 12) fprintf(stderr, "radio: G2 RAM staging missing or outdated\n");
    else if (rc != 0) fprintf(stderr, "radio: %s returned %d\n", op, rc);
    return rc;
}

int radio_load(const char *hook, const volatile int *stop) {
    (void)hook;
    const int analog = pigeon_subclass42();
    fprintf(stderr, "radio: checking for Pigeon die (2ca3:5002) on USB... subclass42=%d\n", analog);
    fflush(stderr);
    const int present = pigeon_on_usb();
    fprintf(stderr, "radio: Pigeon die %s on USB\n", present ? "found" : "NOT found");
    fflush(stderr);
    for (int i = 0; analog && i < 5 && !(stop && *stop); i++) {
        if (sends(200)) {
            if (run_pigeon(VERIFY_RECEIVER, 0) != 0) {
                fprintf(stderr, "radio: refusing unidentified Pigeon stream\n");
                return -1;
            }
            fprintf(stderr, "radio: existing stream verified\n");
            return 0;
        }
        if (present) fprintf(stderr, "radio: die on USB but not streaming (attempt %d/5)\n", i + 1);
        usleep(200000);
    }
    if (stop && *stop) return -1;
    const int rc = run_pigeon(START_RECEIVER, 0);
    if (rc == 0) {
        for (int i = 0; i < 30 && !(stop && *stop); i++) {
            if (sends(200)) {
                fprintf(stderr, "radio: Pigeon die is streaming\n"); fflush(stderr);
                return 0;
            }
            if (i % 5 == 4) fprintf(stderr, "radio: waiting for samples (%d/30)...\n", i + 1);
            usleep(500000);
        }
        /* An untuned or quiet receiver still produces samples. */
        fprintf(stderr, "radio: sender started but no USB samples arrived\n");
        return -1;
    }
    fprintf(stderr, "radio: bringup failed (rc=%d).\n", rc); fflush(stderr);
    return -1;
}
int radio_stock(int wait) { (void)wait; return run_pigeon(RESTORE_STOCK, 0) == 0 ? 0 : -1; }

/* ---- radio.h ---- */
int radio_hooked(void) { return sends(200); }
int radio_ready(void) { return sends(200); }
int radio_park(int wait_ms, const volatile int *stop) { (void)wait_ms; (void)stop; return 0; }

int radio_tune(int mhz) {
    const int nf = pigeon_nf(mhz);
    if (!nf || R.running) return -1;
    R.pending_nf = 0;
    if (access(PIGEON_STAGE "/pigeon_nf.ready", F_OK) == 0) {
        fprintf(stderr, "radio: request %d MHz (NF %d), awaiting video sync\n", mhz, nf); fflush(stderr);
        unsigned iface = IFACE;
        if (R.fd >= 0) { ioctl(R.fd, USBDEVFS_RELEASEINTERFACE, &iface); close(R.fd); R.fd = -1; }
        const int rc = run_pigeon(TUNE_RECEIVER, nf);
        if (rc != 0) return -1;
        R.pending_nf = nf;
        const char *why;
        R.fd = attach(&why);
        if (R.fd < 0) { fprintf(stderr, "radio: reattach after tune failed: %s\n", why); fflush(stderr); return -1; }
        return 0;
    }
    const char *v = getenv("TG_ANALOG_PIGEON_MHZ");
    const int at = v && atoi(v) > 0 ? atoi(v) : TG_RECEIVER_FIXED_MHZ;
    if (mhz == at) return 0;
    fprintf(stderr, "radio: the Pigeon die receives %d MHz and cannot be retuned while it runs\n", at); fflush(stderr);
    return -1;
}

static void cond_init(void) {
    pthread_condattr_t a;
    pthread_condattr_init(&a);
    pthread_condattr_setclock(&a, CLOCK_MONOTONIC);
    pthread_cond_init(&R.cv, &a);
    pthread_condattr_destroy(&a);
}

static void release(void) {
    if (R.fd >= 0) close(R.fd);         /* first: the kernel may still receive into buf */
    R.fd = -1;
    free(R.buf); free(R.ring);
    R.buf = NULL; R.ring = NULL;
}

int radio_open(void) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    const char *why;
    if (pthread_once(&once, cond_init) != 0) return -1;
    if ((R.fd = attach(&why)) < 0) { fprintf(stderr, "radio: %s\n", why); fflush(stderr); return -1; }
    R.buf = malloc((size_t)URBS * URB_SIZE);
    R.ring = malloc(RING * sizeof *R.ring);
    if (R.buf && R.ring) return 0;
    release();
    return -1;
}

static int submit(unsigned i) {
    return queue_urb(R.fd, &R.urb[i], R.buf + (size_t)i * URB_SIZE);
}

/* One bounded decoder block of phase steps. */
static void take(const int8_t *step, unsigned n) {
    const uint64_t t = now_us();
    const int stale = pigeon_repeated(&R.history, step, n);
    pthread_mutex_lock(&R.mu);
    const int full = R.wr - R.rd >= RING;
    R.st.frames++;
    if (full) R.st.overruns++;
    if (full || stale) R.st.ring_lost += n;
    R.st.packed += n;
    pthread_mutex_unlock(&R.mu);
    const uint32_t lost = pigeon_account(&R.clock, t, n, full || stale);
    R.delivered += n;
    if (stale) R.stale += n;
    if (t - R.report_us >= 1000000) {
        fprintf(stderr, "radio: Pigeon %llu kB/s, repeated blocks %u/%u samples, phase only, max_idle_us=%llu overrun_total=%llu\n",
                (unsigned long long)R.delivered * 1000 / (t - R.report_us), R.stale, R.delivered,
                (unsigned long long)R.clock.max_idle_us, (unsigned long long)R.st.overruns);
        R.report_us = t;
        R.clock.max_idle_us = 0;
        R.stale = R.delivered = 0;
    }
    if (full || stale) return;

    radio_frame_t *f = &R.ring[R.wr % RING];
    uint8_t *ph = f->u.bytes + sizeof f->u.h;
    memset(&f->u.h, 0, sizeof f->u.h);
    f->u.h.magic = IQP_MAGIC;
    f->u.h.seq = R.seq++;
    f->u.h.fmt = IQP_FMT_PHASE8;
    f->u.h.n = (uint16_t)n;
    f->u.h.lost = lost;

    /* Preserve signed phase increments including reconstructed sync tips.
     * The legacy peak and gain-follow indicators require amplitude samples. */
    R.phase = pigeon_phase(R.phase, step, ph, n);

    f->t_us = t;
    f->gain_epoch = 0; f->gain = 0; f->led = 0;
    pthread_mutex_lock(&R.mu);
    R.wr++;
    pthread_cond_signal(&R.cv);
    pthread_mutex_unlock(&R.mu);
}

int radio_pigeon_rows(void) {
    int kind = __atomic_load_n(&R.format, __ATOMIC_ACQUIRE);
    return kind == PR_ROWS ? 1 : kind == PR_RAW ? 0 : -1;
}

static void deliver(unsigned kind, const uint8_t *p, unsigned n) {
    if (kind == PR_RAW) {
        for (unsigned off = 0; off < n; off += PHASE_BLOCK)
            take((const int8_t *)p + off, n-off < PHASE_BLOCK ? n-off : PHASE_BLOCK);
        return;
    }
    _Static_assert(URB_SIZE + sizeof(struct iqp_frame_hdr) <= RADIO_FRAME_MAX, "PRW1 receive buffer");
    pthread_mutex_lock(&R.mu);
    R.st.frames++;
    R.st.packed += n;
    if (R.wr - R.rd >= RING) {
        R.st.overruns++;
        pthread_mutex_unlock(&R.mu);
        return;
    }
    radio_frame_t *f = &R.ring[R.wr % RING];
    memset(&f->u.h, 0, sizeof f->u.h);
    f->u.h.fmt = RADIO_FMT_ROWS;
    f->u.h.n = (uint16_t)n;
    memcpy(f->u.bytes + sizeof f->u.h, p, n);
    f->t_us = now_us();
    R.wr++;
    pthread_cond_signal(&R.cv);
    pthread_mutex_unlock(&R.mu);
}

static void *reader(void *arg) {
    (void)arg;
    struct sched_param sp = { .sched_priority = 38 };
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
    unsigned head = 0, queued = 0;      /* transfers on one endpoint end in the order they were sent */
    while (queued < URBS && submit(queued) == 0) queued++;
    uint64_t last = now_us();
    int broke = queued < URBS;
    while (!broke && !__atomic_load_n(&R.stop, __ATOMIC_ACQUIRE)) {
        struct usbdevfs_urb *u = NULL;
        if (ioctl(R.fd, USBDEVFS_REAPURBNDELAY, &u) != 0) {
            if (errno == EINTR) continue;
            if (errno != EAGAIN) broke = 1;
            else if (now_us() - last > SILENT_MS * 1000u) broke = 1;
            else {
                struct pollfd p = { .fd = R.fd, .events = POLLOUT };
                if (poll(&p, 1, 20) > 0 && (p.revents & ~POLLOUT)) broke = 1;
            }
            continue;
        }
        queued--;
        if (u != &R.urb[head] || u->status != 0 || (unsigned)u->actual_length > URB_SIZE) {
            fprintf(stderr, "radio: bulk completion order=%d status=%d\n", u == &R.urb[head], u ? u->status : -1);
            broke = 1; continue;
        }
        if (u->actual_length > 0 && __atomic_load_n(&R.draining, __ATOMIC_ACQUIRE)) {
            R.report_us = last = now_us();
        } else if (u->actual_length > 0) {
            unsigned n = (unsigned)u->actual_length;
            unsigned prior = R.probe.kind ? 0 : R.probe.size;
            int kind = pr_identify(&R.probe, u->buffer, n);
            if (kind == PR_BAD) { broke = 1; break; }
            if (kind != PR_PENDING) {
                __atomic_store_n(&R.format, kind, __ATOMIC_RELEASE);
                if (prior) deliver(kind, R.probe.prefix, prior);
                deliver(kind, u->buffer, n);
            }
            last = now_us();
        }
        if (submit(head) != 0) { broke = 1; continue; }
        queued++;
        head = (head + 1) % URBS;
    }
    const uint64_t quiet_ms = (now_us() - last) / 1000u;
    const unsigned pending = queued;
    for (unsigned i = 0; i < URBS; i++) ioctl(R.fd, USBDEVFS_DISCARDURB, &R.urb[i]);
    while (queued) {
        struct usbdevfs_urb *u = NULL;
        struct pollfd p = { .fd = R.fd, .events = POLLOUT };
        if (ioctl(R.fd, USBDEVFS_REAPURBNDELAY, &u) == 0) queued--;
        else if (errno != EAGAIN || poll(&p, 1, 500) <= 0) break;
    }
    pthread_mutex_lock(&R.mu);
    if (broke) {
        fprintf(stderr, "radio: USB stopped after %u transfers, quiet for %llu ms, queued=%u\n",
                (unsigned)R.st.frames, (unsigned long long)quiet_ms, pending);
        R.st.failed = 1;
        R.st.silent_ms = (uint32_t)quiet_ms;
    }
    pthread_cond_signal(&R.cv);
    pthread_mutex_unlock(&R.mu);
    return NULL;
}

int radio_start(int antennas, uint32_t flags) {
    (void)antennas; (void)flags;        /* one antenna; nothing of the Sparrow2 stream's to choose */
    __atomic_store_n(&R.stop, 0, __ATOMIC_RELEASE);
    R.wr = R.rd = 0; R.phase = 0;
    memset(&R.probe, 0, sizeof R.probe);
    __atomic_store_n(&R.format, PR_PENDING, __ATOMIC_RELEASE);
    memset(&R.clock, 0, sizeof R.clock);
    memset(&R.history, 0, sizeof R.history);
    R.report_us = now_us();
    R.stale = R.delivered = 0;
    memset(&R.st, 0, sizeof R.st);
    __atomic_store_n(&R.draining, R.pending_nf != 0, __ATOMIC_RELEASE);
    if (pthread_create(&R.th, NULL, reader, NULL) != 0) return -1;
    R.running = 1;
    /* The sender only checks NF between chunks. Without a USB consumer its
     * writer can block before reaching the next check. Never score that data. */
    if (R.pending_nf) {
        if (run_pigeon(VERIFY_NF, R.pending_nf) != 0) {
            radio_stop();
            return -1;
        }
        R.pending_nf = 0;
        __atomic_store_n(&R.draining, 0, __ATOMIC_RELEASE);
    }
    return 0;
}

radio_frame_t *radio_next(int ms) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    t.tv_nsec += (long)(ms % 1000) * 1000000L; t.tv_sec += ms / 1000;
    if (t.tv_nsec >= 1000000000L) { t.tv_nsec -= 1000000000L; t.tv_sec++; }
    pthread_mutex_lock(&R.mu);
    while (R.wr == R.rd && !R.st.failed)
        if (pthread_cond_timedwait(&R.cv, &R.mu, &t) != 0) break;
    radio_frame_t *f = R.wr == R.rd ? NULL : &R.ring[R.rd % RING];
    pthread_mutex_unlock(&R.mu);
    return f;
}

void radio_done(void) {
    pthread_mutex_lock(&R.mu);
    R.rd++;
    pthread_mutex_unlock(&R.mu);
}

void radio_direct(void (*take_frame)(radio_frame_t *)) { (void)take_frame; }     /* never: radio_small() is 0 */
int radio_small(void) { return 0; }
/* Digital IQ normalization is automatic on the die. FM-S8 supplies no
 * amplitude on which to base a calibrated gain change. */
void radio_gain(int db) { (void)db; }
void radio_gain_again(int db) { (void)db; }
void radio_fields(uint32_t run, uint32_t at, uint32_t len16) { (void)run; (void)at; (void)len16; }
void radio_stats(radio_stats_t *s) { pthread_mutex_lock(&R.mu); *s = R.st; pthread_mutex_unlock(&R.mu); }

void radio_stop(void) {
    if (!R.running) return;
    __atomic_store_n(&R.stop, 1, __ATOMIC_RELEASE);
    pthread_join(R.th, NULL);
    R.running = 0;
}

void radio_close(void) {
    radio_stop();
    release();
}
#endif
