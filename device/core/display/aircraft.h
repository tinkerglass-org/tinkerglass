/*
 * aircraft.h — the aircraft's picture gets the video plane from the app in front.
 *
 * When an aircraft connects, the UI tells the system "start_sdr" on a thread of its own, and
 * dji_media_server then asks for the video plane once, 25 to 100 ms later (measured on a Goggles N3).
 * While an app holds the plane it fails, and the picture stays black until the aircraft reconnects.
 * So the UI's call waits here while the app is asked to end (SIGTERM, as tgd's stop does), for at
 * most limits.aircraft_wait_ms. An app that is closing by itself gives up its lease before the plane
 * (tg_ui and PC Display do), so one that did so just now is waited for too.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_AIRCRAFT_H
#define TG_AIRCRAFT_H

#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#define AIRCRAFT_SCENE 1        /* gs_sysmode_scene_e: start_sdr / stop_sdr */
#define AIRCRAFT_BEGIN 1        /* 2: end */

/* Who has to go, from the lease's line: its pid when the UI is hidden or the line says
 * "aircraft=close", else 0 (analog shows the UI over its picture and has the radio itself). */
static inline pid_t aircraft_holder(const char *line) {
    char *end;
    const long pid = strtol(line, &end, 10);
    if (end == line || pid <= 1 || pid > INT_MAX) return 0;    /* cast, a larger one could be -1: every process */
    const char *a = strstr(end, "alpha=");
    if (a && atoi(a + 6) > 0 && !strstr(end, "aircraft=close")) return 0;
    return (pid_t)pid;
}

/* A zombie counts as gone once it is the last thread: only then are its descriptors closed and the plane free.
 * PC Display's first thread is a zombie about 200 ms before its decoder thread lets the plane go (measured). */
static inline int aircraft_gone(pid_t pid) {
    char path[48], b[256] = "";
    if (kill(pid, 0) != 0 && errno == ESRCH) return 1;
    snprintf(path, sizeof path, "/proc/%d/stat", (int)pid);
    FILE *f = fopen(path, "re");
    if (!f) return errno == ENOENT;
    const size_t n = fread(b, 1, sizeof b - 1, f);
    fclose(f);
    b[n] = 0;
    const char *p = strrchr(b, ')');
    char state;
    int threads;                /* field 20 */
    return p && sscanf(p + 1, " %c %*s %*s %*s %*s %*s %*s %*s %*s %*s %*s %*s %*s %*s %*s %*s %*s %d", &state, &threads) == 2 &&
           (state == 'Z' || state == 'X') && threads <= 1;
}

static inline long long aircraft_now(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}

/* The app that last had to go (0: none) and when it last held the lease; one thread writes, another reads. */
typedef struct { pid_t pid; long long at; } aircraft_last;

static inline void aircraft_seen(aircraft_last *l, const char *line) {
    __atomic_store_n(&l->at, aircraft_now(), __ATOMIC_RELAXED);
    __atomic_store_n(&l->pid, aircraft_holder(line), __ATOMIC_RELEASE);
}

/* Asks the lease's app to end and waits for it; without a lease (an empty line), waits for the last one's app if it
 * held it within closing_ms (short: later the pid may be another process, or the app goes on without the plane).
 * *ms: how long that took. 1 it is gone, 0 it still runs, -1 it could not be asked (errno), -2 no app has to go. */
static inline int aircraft_clear(const char *line, aircraft_last *l, int closing_ms, int wait_ms, pid_t *pid, int *ms) {
    const long long start = aircraft_now();
    *ms = 0;
    if (*line) {
        if (!(*pid = aircraft_holder(line))) return -2;
        if (kill(*pid, SIGTERM) != 0 && errno != ESRCH) return -1;
    } else {
        *pid = __atomic_load_n(&l->pid, __ATOMIC_ACQUIRE);
        if (!*pid || start - __atomic_load_n(&l->at, __ATOMIC_RELAXED) > closing_ms || aircraft_gone(*pid)) { *pid = 0; return -2; }
    }
    for (;; usleep(5000)) {
        const int gone = aircraft_gone(*pid);
        *ms = (int)(aircraft_now() - start);
        if (gone || *ms >= wait_ms) return gone;
    }
}

#endif
