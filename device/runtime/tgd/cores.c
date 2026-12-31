/*
 * The core processes under tgd: the hub (core.hub) and the link (core.link). Each is started
 * with the session, restarted with a backoff when it dies, and stopped at the end of the session.
 *
 * Nothing here may delay or endanger the UI: they start after dji_glasses was spawned, a start
 * is one fork/exec, deaths are noticed with WNOHANG in the session loop and never count as a UI
 * crash, and the health check and the boot attempt ladder don't look at them. A version without one of them in its index simply runs without it.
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
static long core_tmo(const char *env, long dflt) {
    const char *v = getenv(env);
    return v ? atol(v) : dflt;
}
#define RESTART_MIN_MS core_tmo("TG_TEST_HUB_RESTART_MS", TG_LIMIT_HUB_RESTART_MIN_MS)
#define STOP_MS core_tmo("TG_TEST_HUB_STOP_MS", TG_LIMIT_HUB_STOP_MS)
#else
#define RESTART_MIN_MS TG_LIMIT_HUB_RESTART_MIN_MS
#define STOP_MS TG_LIMIT_HUB_STOP_MS
#endif

static void core_setup(tgd_core *c, const char *name, const char *mod_id, const char *file,
                       int imu_stopper, int pass_dir, const char *version_dir, const idx_t *x) {
    memset(c, 0, sizeof *c);
    snprintf(c->name, sizeof c->name, "%s", name);
    if (mod_id) snprintf(c->mod_id, sizeof c->mod_id, "%s", mod_id);
    c->imu_stopper = imu_stopper;
    const char *base = strrchr(file, '/');
#ifdef TG_FLAT
    /* a program lies in /vendor by its name (host/core/src/flat.ts, flatBinName) */
    char flat[TGC_PATH_MAX];
    snprintf(flat, sizeof flat, TG_FLAT_PREFIX "%s", base ? base + 1 : file);
    c->enabled = idx_find(x, flat) != NULL;
    tgc_path(c->path, sizeof c->path, flat);
#else
    c->enabled = idx_find(x, file) != NULL;
    /* from the resolved version dir, like LD_PRELOAD: an install during the session doesn't
     * change what a restart runs */
    snprintf(c->path, sizeof c->path, "%s/%s", version_dir, file);
#endif
    if (pass_dir) snprintf(c->arg, sizeof c->arg, "%s", version_dir);
    snprintf(c->argv0, sizeof c->argv0, "%s", base ? base + 1 : file);
    c->backoff_ms = RESTART_MIN_MS;
}

void cores_setup(tgd_cores *s, const char *version_dir, const idx_t *x) {
    memset(s, 0, sizeof *s);
    core_setup(&s->c[0], "hub", NULL, TG_FILE_HUB, 1, 0, version_dir, x);
    /* the link reads the version's menu file (the apps it may start) */
    core_setup(&s->c[1], "link", NULL, TG_FILE_LINK, 0, 1, version_dir, x);
#ifdef TG_FLAT
    s->c[1].enabled = 0;     /* it serves the link interfaces of our USB mode, which the N3 does not have */
#endif
    s->n = 2;
    for (int i = 0; i < x->nservices && s->n < TGD_CORES; i++) {
        /* the hub and the link run above, with their arguments: a second copy would only fail */
        if (!strcmp(x->services[i].path, TG_FILE_HUB) || !strcmp(x->services[i].path, TG_FILE_LINK)) {
            tgc_log('W', "tgd", "%s: service %s is a core process; not started twice", x->services[i].id, x->services[i].path);
            continue;
        }
        core_setup(&s->c[s->n], x->services[i].id, x->services[i].id, x->services[i].path,
                   0, 0, version_dir, x);
        s->n++;
    }
}

static pid_t spawn(const tgd_core *c, const char *arg_override) {
    const char *arg = arg_override ? arg_override : c->arg;
    pid_t pid = fork();
    if (pid != 0) return pid;
    signal(SIGTERM, SIG_DFL);
    signal(SIGPIPE, SIG_DFL);
    unsetenv("LD_PRELOAD");
    if (c->mod_id[0]) {
        const char *d = strncmp(c->mod_id, "core.", 5) == 0 ? c->mod_id + 5 : c->mod_id;
        char run_root[TGC_PATH_MAX], run_dir[TGC_PATH_MAX], data_dir[TGC_PATH_MAX];
        char conf[TGC_PATH_MAX], cfg[TGC_PATH_MAX];
        tgc_path(run_root, sizeof run_root, TG_PATH_RUN);
        tgc_join(run_dir, sizeof run_dir, TG_PATH_RUN, d);
        tgc_join(data_dir, sizeof data_dir, TG_PATH_DATA, d);
        snprintf(conf, sizeof conf, "%s.conf", c->mod_id);
        tgc_join(cfg, sizeof cfg, TG_PATH_CONFIG, conf);
        setenv("TG_MOD_ID", c->mod_id, 1);
        setenv("TG_RUN_ROOT", run_root, 1);
        setenv("TG_RUN_DIR", run_dir, 1);
        setenv("TG_DATA_DIR", data_dir, 1);
        setenv("TG_CONFIG_FILE", cfg, 1);
    }
    /* never on tgd's stdout: that is the JSON channel of a foreground `tgd start` */
    int nul = open("/dev/null", O_RDWR);
    if (nul >= 0) { dup2(nul, 0); dup2(nul, 1); dup2(nul, 2); if (nul > 2) close(nul); }
    execl(c->path, c->argv0, arg && *arg ? arg : (char *)NULL, (char *)NULL);
    _exit(127);
}

static void core_poll(tgd_core *c) {
    if (!c->enabled) return;
    int64_t now = tgc_mono_ms();
    if (c->pid > 0) {
        int st;
        if (waitpid(c->pid, &st, WNOHANG) != c->pid) return;
        long ran = (long)(now - c->started);
        char why[64];
        if (WIFSIGNALED(st)) snprintf(why, sizeof why, "killed by signal %d", WTERMSIG(st));
        else snprintf(why, sizeof why, "exited with %d", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
        /* one that ran a while starts over at the short delay; one that keeps dying waits
         * longer each time, up to TG_LIMIT_HUB_RESTART_MAX_MS */
        if (ran >= TG_LIMIT_HUB_RESTART_MAX_MS) c->backoff_ms = RESTART_MIN_MS;
        c->next = now + c->backoff_ms;
        tgc_log('W', "tgd", "%s %s after %ld ms; restarting in %ld ms", c->name, why, ran, c->backoff_ms);
        c->backoff_ms = c->backoff_ms * 2 > TG_LIMIT_HUB_RESTART_MAX_MS ? TG_LIMIT_HUB_RESTART_MAX_MS : c->backoff_ms * 2;
        c->pid = 0;
        c->term_at = 0;
        return;
    }
    if (now < c->next) return;
    c->pid = spawn(c, NULL);
    if (c->pid < 0) {
        tgc_log('E', "tgd", "%s: fork failed: %s", c->name, strerror(errno));
        c->pid = 0;
        c->next = now + c->backoff_ms;
        return;
    }
    c->started = now;
    c->term_at = 0;
    tgc_log('I', "tgd", "%s started (pid %d)", c->name, (int)c->pid);
}

static void core_term(tgd_core *c) {
    if (!c->enabled && !c->pid) return;
    c->enabled = 0;                            /* no restarts from here on */
    if (c->pid > 0 && !c->term_at) {
        kill(c->pid, SIGTERM);
        c->term_at = tgc_mono_ms();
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

static void core_finish(tgd_core *c) {
    core_term(c);
    if (c->pid > 0) {
        if (reap_by(c->pid, c->term_at + STOP_MS))
            tgc_log('E', "tgd", "%s did not stop in %ld ms, killed", c->name, (long)STOP_MS);
        else
            tgc_log('I', "tgd", "%s stopped", c->name);
        c->pid = 0;
        c->term_at = 0;
    }
    if (!c->imu_stopper) return;
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_HUB_IMU_ON);
    if (!tgc_exists(p) || !tgc_exists(c->path)) return;
    tgc_log('W', "tgd", "the hub left the MCU attitude stream marked on: running its stopper");
    pid_t s = spawn(c, "-Z");
    if (s < 0) return;
    if (reap_by(s, tgc_mono_ms() + TG_LIMIT_HUB_STOPPER_MS))
        tgc_log('E', "tgd", "hub stopper hung, killed");
}

void cores_poll(tgd_cores *s) {
    for (int i = 0; i < s->n; i++) core_poll(&s->c[i]);
}

void cores_term_link(tgd_cores *s) { core_term(&s->c[1]); }

/* The link first: it may be starting an app through the menu, which is about to stop. */
void cores_term(tgd_cores *s) {
    for (int i = s->n - 1; i >= 0; i--) core_term(&s->c[i]);
}

void cores_finish(tgd_cores *s) {
    for (int i = s->n - 1; i >= 0; i--) core_finish(&s->c[i]);
}

void cores_restart_services(tgd_cores *s) {
    int had[TGD_CORES] = {0};
    for (int i = s->n - 1; i >= 2; i--) {
        had[i] = s->c[i].enabled;
        core_term(&s->c[i]);
    }
    for (int i = s->n - 1; i >= 2; i--) {
        core_finish(&s->c[i]);
        if (had[i]) {
            s->c[i].enabled = 1;
            s->c[i].next = 0;
            s->c[i].term_at = 0;
            s->c[i].backoff_ms = RESTART_MIN_MS;
        }
    }
}

/* Non-reaping liveness check: kill(pid, 0) succeeds for an unreaped zombie child,
 * whereas waitid(WNOWAIT) reports an exited child without consuming its wait status. */
static int core_alive(pid_t pid) {
    if (pid <= 0 || kill(pid, 0) != 0) return 0;
    siginfo_t si;
    memset(&si, 0, sizeof si);
    if (waitid(P_PID, (id_t)pid, &si, WEXITED | WNOHANG | WNOWAIT) != 0) return 0;
    return si.si_pid == 0;
}

int cores_healthy(const tgd_cores *s, char *report, size_t n) {
    int enabled = 0, ok = 1;
    size_t off = (size_t)snprintf(report, n, "headless");
    for (int i = 0; i < s->n; i++) {
        const tgd_core *c = &s->c[i];
        if (!c->enabled) continue;
        enabled++;
        int alive = core_alive(c->pid);
        if (!alive) ok = 0;
        if (off < n) off += (size_t)snprintf(report + off, n - off, " %s=%s", c->name, alive ? "running" : "down");
    }
    if (!enabled) {
        if (off < n) snprintf(report + off, n - off, " (nothing to supervise)");
        return 0;
    }
    return ok;
}

int cores_is_core(const tgd_cores *s, pid_t pid, const char *base) {
    if (!strcmp(base, strrchr("/" TG_FILE_HUB, '/') + 1) || !strcmp(base, strrchr("/" TG_FILE_LINK, '/') + 1))
        return 1;
    /* match only the supervised PID: another process running the same executable (e.g. a menu entry) stops with stop_apps */
    for (int i = 2; s && i < s->n; i++)
        if (s->c[i].pid > 0 && s->c[i].pid == pid) return 1;
    return 0;
}
