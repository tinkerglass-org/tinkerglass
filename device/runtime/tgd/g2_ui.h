/* SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef TGD_G2_UI_H
#define TGD_G2_UI_H

#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

/* G2 has a flat /system/bin, but uses the versioned TinkerGlass layout.
 * TG_FLAT selects the N3 installer and is unrelated to the DJI UI domain. */
static inline int g2_target(void) { return !strcmp(TG_PLATFORM, "zv900"); }

/* Linux stat field 22 and CLOCK_BOOTTIME include suspend. Allow a full
 * tick for the start time rounded down by the kernel. */
static inline long g2_age_ms(char *stat, pid_t pid, long hz, int64_t now) {
    if (pid <= 1 || hz <= 0 || now <= 0) return -1;
    char *end;
    errno = 0;
    if (strtol(stat, &end, 10) != pid || errno || strncmp(end, " (", 2)) return -1;
    char *close = strrchr(end, ')');  /* comm may itself contain ')' */
    if (!close || close[1] != ' ') return -1;
    char *save = NULL, *tok = strtok_r(close + 2, " ", &save);
    if (!tok || tok[1] || !strchr("RSDI", tok[0])) return -1;
    for (int field = 4; field <= 22; field++) {
        tok = strtok_r(NULL, " ", &save);
        if (!tok) return -1;
        const char *digits = tok + (*tok == '-' && field < 22);
        if (!*digits || digits[strspn(digits, "0123456789")]) return -1;
    }
    if (!strtok_r(NULL, " ", &save)) return -1;  /* truncated start field */
    errno = 0;
    unsigned long long ticks = strtoull(tok, &end, 10);
    if (errno || *end || !ticks || ticks >= INT64_MAX / 1000) return -1;
    int64_t start = (int64_t)(ticks + 1) * 1000;
    int64_t upper = start / hz + (start % hz != 0);
    if (now < (int64_t)ticks * 1000 / hz) return -1;
    if (now <= upper) return 0;
    return now - upper > LONG_MAX ? LONG_MAX : (long)(now - upper);
}

/* A report for an earlier child, a partial write, or modules loaded with
 * no display activity must not certify this G2 launch. A frame proves a
 * display call occurred, not that a person could see or use the menu. */
static inline int g2_health_ok(const char *report, pid_t child, int expected) {
    int pid, loaded, count, seconds;
    long frames;
    char extra = 0;
    int n = sscanf(report, TGC_HEALTH_FMT "%c", &pid, &loaded, &count, &frames, &seconds, &extra);
    return child > 1 && expected > 0 &&
           (n == 5 || (n == 6 && (extra == '\n' || extra == ' '))) &&
           pid == child && loaded == expected && count == expected && frames > 0 && seconds > 0;
}

/* Require explicit init acknowledgement. An absent property is never a
 * stopped service. An update handover already owns a stopped UI. */
enum { G2_UI_STOPPED = 0, G2_UI_REFUSED = -2, G2_UI_RESTORE = -3 };
static inline int g2_stop_checked(int handover,
                                int (*state)(const char *, char *, size_t),
                                int (*request)(const char *, int)) {
    char st[32] = "";
    if (state(TG_INIT_UI_SERVICE, st, sizeof st) < 0) return G2_UI_REFUSED;
    if (handover) return !strcmp(st, "stopped") ? G2_UI_STOPPED : G2_UI_REFUSED;
    if (strcmp(st, "running") || request(TG_INIT_UI_SERVICE, 0) != 0)
        return G2_UI_REFUSED;
    for (int t = 0; t < TG_LIMIT_STOP_TIMEOUT_MS; t += 100) {
        tgc_sleep_ms(100);
        st[0] = 0;
        if (state(TG_INIT_UI_SERVICE, st, sizeof st) < 0) break;
        if (!strcmp(st, "stopped")) {
            /* Use the existing five-second settle interval to catch an
             * independent DJI restart before handing over the display. */
            for (int elapsed = 0; elapsed < 5000; elapsed += 100) {
                tgc_sleep_ms(100);
                st[0] = 0;
                if (state(TG_INIT_UI_SERVICE, st, sizeof st) < 0) return G2_UI_RESTORE;
                if (!strcmp(st, "running")) return G2_UI_REFUSED;
                if (strcmp(st, "stopped")) return G2_UI_RESTORE;
            }
            return G2_UI_STOPPED;
        }
        if (strcmp(st, "running") && strcmp(st, "stopping")) break;
    }
    return G2_UI_RESTORE;
}

/* Recovery asks init exactly once, even after an unconfirmed stop.
 * A request being accepted does not imply that the UI stayed running. */
enum { G2_HOME_READY = 0, G2_HOME_DENIED = -1, G2_HOME_UNCONFIRMED = -2 };
static inline int g2_restore_checked(int (*state)(const char *, char *, size_t),
                                     int (*request)(const char *, int)) {
    if (request(TG_INIT_UI_SERVICE, 1) != 0) return G2_HOME_DENIED;
    int running = 0;
    for (int t = 0; t < 5000; t += 100) {
        char st[32] = "";
        tgc_sleep_ms(100);
        if (state(TG_INIT_UI_SERVICE, st, sizeof st) >= 0 && !strcmp(st, "running")) {
            if (++running == 2) return G2_HOME_READY;
        } else running = 0;
    }
    return G2_HOME_UNCONFIRMED;
}

/* Like OpenDJI's G2 launcher, pass LD_PRELOAD to env *after* runcon.
 * Otherwise the toybox helpers themselves would run the plugin constructors.
 * Never fall through to launching dji_glasses in the shell's domain. */
static inline void g2_exec(const char *ui, const char *preload, const char *real) {
    char runcon[TGC_PATH_MAX], env[TGC_PATH_MAX], probe[TGC_PATH_MAX];
    tgc_path(runcon, sizeof runcon, "/system/bin/runcon");
    tgc_path(env, sizeof env, "/system/bin/env");
    if (unsetenv("LD_PRELOAD") < 0) _exit(127);
    const char *domain = "u:r:dji_glasses:s0";
    if (!ui) {
        tgc_path(probe, sizeof probe, "/system/bin/true");
        execl(runcon, "runcon", domain, env, probe, (char *)NULL);
        _exit(127);
    }
    if (setenv("TG_CURRENT_DIR", real, 1) < 0) _exit(127);
    char *arg = malloc(sizeof "LD_PRELOAD=" + strlen(preload));
    if (!arg) _exit(127);
    strcpy(arg, "LD_PRELOAD=");
    strcat(arg, preload);
    execl(runcon, "runcon", domain, env, arg, ui, "-g", "-f", (char *)NULL);
    _exit(127);
}

/* Check this session's actual permission before stopping DJI Home. Root
 * identity alone did not imply that runcon was allowed on build 39158. */
static inline int g2_ui_ready(void) {
    if (!g2_target()) return 1;
    pid_t pid = fork();
    if (pid < 0) return 0;
    if (!pid) g2_exec(NULL, NULL, NULL);
    int status;
    for (int i = 0; i < 100; ++i) {
        pid_t r = waitpid(pid, &status, WNOHANG);
        if (r == pid) return WIFEXITED(status) && WEXITSTATUS(status) == 0;
        if (r < 0 && errno != EINTR) return 0;
        tgc_sleep_ms(20);
    }
    kill(pid, SIGKILL);
    while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
    return 0;
}
#endif
