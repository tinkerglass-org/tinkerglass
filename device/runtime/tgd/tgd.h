/* tgd — tinkerglass launcher, supervisor and installer.
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef TGD_H
#define TGD_H

#include <stdio.h>

#include "tgc.h"
#include "index.h"
#include "plat.h"

#ifndef TG_BUILD_VERSION
#define TG_BUILD_VERSION "dev"
#endif

/* Real path of a contract path, or of a file in a contract dir. */
#define P(buf, abs) tgc_path((buf), sizeof(buf), (abs))
#define PJ(buf, dir, name) tgc_join((buf), sizeof(buf), (dir), (name))

/* Print {"ok":false,"error":...} and return 1. */
int tgd_fail(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

/* Load the index of the current version. 0 ok. */
int tgd_load_current(idx_t *x, char *err, int errlen);
/* Name of the directory `current` points to (no path), or "" */
void tgd_current_dir(char *out, int n);
/* Build properties joined, for the "build changed since install" check. */
void tgd_build_id(char *out, int n);
/* 1 while the vendor root is the RAM install tmpfs (install.c). */
int tgd_is_ram(void);
/* 1 if a session (tgd start/boot) currently holds the session lock. */
int tgd_session_running(void);
/* Ask a running session to stop and wait. 0 when stopped (or none ran). */
int tgd_session_stop(int timeout_ms);

/* Directory tree (tree.c). tree_dir: 0 ok, 1 mode/label not fixable (why set),
 * -1 missing / not a directory. */
int tree_dir(const char *real, mode_t mode, const char *label, int create, int check_only, char *why, size_t n);
/* Create/repair the data tree (+ per-mod dirs of x, may be NULL). 0 ok, 1 warning in err, -1 error. */
int tgd_tree_ensure(const idx_t *x, char *err, int n);
/* Same, read-only. */
int tgd_tree_check(const idx_t *x, char *err, int n);

/* The hub (hub.c): core.hub's process, started and supervised by the session. */
typedef struct tgd_hub {
    char path[TGC_PATH_MAX];  /* <resolved version dir>/TG_FILE_HUB */
    int enabled;              /* the index lists it, and the session isn't ending */
    pid_t pid;                /* 0 = not running */
    int64_t started, next, term_at;
    long backoff_ms;
} tgd_hub;
void hub_setup(tgd_hub *h, const char *version_dir, const idx_t *x);
void hub_poll(tgd_hub *h);    /* start when due, notice a death (never blocks) */
void hub_term(tgd_hub *h);    /* SIGTERM, no more restarts (never blocks) */
void hub_finish(tgd_hub *h);  /* wait, kill what is left, run the IMU stopper if needed (bounded) */

int cmd_session(int boot, int detach);
int cmd_commit(const char *stage, int ram);
int cmd_finalize(void);
int cmd_rollback(void);
int cmd_uninstall(int purge);
int cmd_leave_ram(void);

#endif
