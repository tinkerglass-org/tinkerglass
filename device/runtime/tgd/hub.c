/*
 * The hub (core.hub) under tgd: started with the session, restarted with a backoff when it
 * dies, stopped at the end of the session.
 *
 * Nothing here may delay or endanger the UI: the hub starts after dji_glasses was spawned, a
 * start is one fork/exec, deaths are noticed with WNOHANG in the session loop and never count
 * as a UI crash, and the health check, the boot attempt ladder and the stable period don't
 * look at it. A version without the hub in its index simply runs without one.
 *
 * At the end of the session tgd sends SIGTERM first (the hub stops the hardware it shares,
 * TG_LIMIT_HUB_STOP_MS at most), stops the UI meanwhile, then waits, kills what is left and,
 * if the IMU marker says a start was never followed by a confirmed stop (the hub and its
 * helper both died), runs the hub's stopper once (TG_LIMIT_HUB_STOPPER_MS at most).
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include "tgd.h"

#ifdef TG_HOST
static long hub_tmo(const char *env, long dflt) {
    const char *v = getenv(env);
    return v ? atol(v) : dflt;
}
#define RESTART_MIN_MS hub_tmo("TG_TEST_HUB_RESTART_MS", TG_LIMIT_HUB_RESTART_MIN_MS)
#define STOP_MS hub_tmo("TG_TEST_HUB_STOP_MS", TG_LIMIT_HUB_STOP_MS)
#else
#define RESTART_MIN_MS TG_LIMIT_HUB_RESTART_MIN_MS
#define STOP_MS TG_LIMIT_HUB_STOP_MS
#endif

void hub_setup(tgd_hub *h, const char *version_dir, const idx_t *x) {
    memset(h, 0, sizeof *h);
    h->enabled = idx_find(x, TG_FILE_HUB) != NULL;
    /* from the resolved version dir, like LD_PRELOAD: an install during the session doesn't
     * change what a restart runs */
    snprintf(h->path, sizeof h->path, "%s/%s", version_dir, TG_FILE_HUB);
    h->backoff_ms = RESTART_MIN_MS;
}

static pid_t spawn(const char *path, const char *arg) {
    pid_t pid = fork();
    if (pid != 0) return pid;
    signal(SIGTERM, SIG_DFL);
    signal(SIGPIPE, SIG_DFL);
    unsetenv("LD_PRELOAD");
    /* never on tgd's stdout: that is the JSON channel of a foreground `tgd start` */
    int nul = open("/dev/null", O_RDWR);
    if (nul >= 0) { dup2(nul, 0); dup2(nul, 1); dup2(nul, 2); if (nul > 2) close(nul); }
    execl(path, "tinkerglass_hub", arg, (char *)NULL);
    _exit(127);
}

void hub_poll(tgd_hub *h) {
    if (!h->enabled) return;
    int64_t now = tgc_mono_ms();
    if (h->pid > 0) {
        int st;
        if (waitpid(h->pid, &st, WNOHANG) != h->pid) return;
        long ran = (long)(now - h->started);
        char why[64];
        if (WIFSIGNALED(st)) snprintf(why, sizeof why, "killed by signal %d", WTERMSIG(st));
        else snprintf(why, sizeof why, "exited with %d", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
        /* a hub that ran a while starts over at the short delay; one that keeps dying waits
         * longer each time, up to TG_LIMIT_HUB_RESTART_MAX_MS */
        if (ran >= TG_LIMIT_HUB_RESTART_MAX_MS) h->backoff_ms = RESTART_MIN_MS;
        h->next = now + h->backoff_ms;
        tgc_log('W', "tgd", "hub %s after %ld ms; restarting in %ld ms", why, ran, h->backoff_ms);
        h->backoff_ms = h->backoff_ms * 2 > TG_LIMIT_HUB_RESTART_MAX_MS ? TG_LIMIT_HUB_RESTART_MAX_MS : h->backoff_ms * 2;
        h->pid = 0;
        return;
    }
    if (now < h->next) return;
    h->pid = spawn(h->path, NULL);
    if (h->pid < 0) {
        tgc_log('E', "tgd", "hub: fork failed: %s", strerror(errno));
        h->pid = 0;
        h->next = now + h->backoff_ms;
        return;
    }
    h->started = now;
    tgc_log('I', "tgd", "hub started (pid %d)", (int)h->pid);
}

void hub_term(tgd_hub *h) {
    if (!h->enabled && !h->pid) return;
    h->enabled = 0;                            /* no restarts from here on */
    if (h->pid > 0) {
        kill(h->pid, SIGTERM);
        h->term_at = tgc_mono_ms();
    }
}

/* Wait for pid until deadline (monotonic ms), then SIGKILL. 1 if it had to be killed. */
static int reap_by(pid_t pid, int64_t deadline) {
    for (;;) {
        if (waitpid(pid, NULL, WNOHANG) == pid) return 0;
        if (tgc_mono_ms() >= deadline) break;
        tgc_sleep_ms(50);
    }
    kill(pid, SIGKILL);
    waitpid(pid, NULL, 0);
    return 1;
}

void hub_finish(tgd_hub *h) {
    hub_term(h);
    if (h->pid > 0) {
        if (reap_by(h->pid, h->term_at + STOP_MS))
            tgc_log('E', "tgd", "hub did not stop in %ld ms, killed", (long)STOP_MS);
        else
            tgc_log('I', "tgd", "hub stopped");
        h->pid = 0;
    }
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_HUB_IMU_ON);
    if (!tgc_exists(p) || !tgc_exists(h->path)) return;
    tgc_log('W', "tgd", "the hub left the MCU attitude stream marked on: running its stopper");
    pid_t s = spawn(h->path, "-Z");
    if (s < 0) return;
    if (reap_by(s, tgc_mono_ms() + TG_LIMIT_HUB_STOPPER_MS))
        tgc_log('E', "tgd", "hub stopper hung, killed");
}
