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

/* The device as tgd's and core.link's lines name it: an air unit (TG_HEADLESS) is not goggles. A
 * line whose verb agrees with it has both forms under TG_HEADLESS instead. */
#ifdef TG_HEADLESS
#define TGD_UNIT "the unit"
#else
#define TGD_UNIT "the goggles"
#endif

/* Real path of a contract path, or of a file in a contract dir. */
#define P(buf, abs) tgc_path((buf), sizeof(buf), (abs))
#define PJ(buf, dir, name) tgc_join((buf), sizeof(buf), (dir), (name))

/* Print {"ok":false,"error":...} and return 1. */
int tgd_fail(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

/* The status as the control protocol has it (TgdStatus); error set when the state is not
 * readable from this domain (state.c). */
struct _tinkerglass_control_v1_TgdStatus;
void tgd_status_fill(struct _tinkerglass_control_v1_TgdStatus *st);
/* "boot" or "start" for a SessionMode, as run/session has it; "" for none. */
const char *tgd_session_mode(int mode);
/* Load the index of the current version. 0 ok. */
int tgd_load_current(idx_t *x, char *err, int errlen);
/* Name of the directory `current` points to (no path), "" if there is none. -1 if unreadable. */
int tgd_current_dir(char *out, int n);
/* The installed version's directory as a real path; -1 when nothing is installed. */
int tgd_version_path(char *out, size_t n);
/* Build properties joined, for the "build changed since install" check. */
void tgd_build_id(char *out, int n);
/* 1 while the vendor root is the RAM install tmpfs (state.c). */
int tgd_is_ram(void);
/* The lock between an install and a session that picks its version: a descriptor, -1 on error. */
int tgd_lock_vendor(int flags);
int tgd_session_healthy(const char *dir);
/* Ask a running session to stop and wait. 0 when stopped (or none ran). */
int tgd_session_stop(int timeout_ms);
/* tgd_session_stop, then the stock UI back if it isn't running. 0 when stopped. */
int tgd_stop_to_stock(void);
/* Ask for a reboot or the power button's power-off; 0 when taken. */
int tgd_power_reboot(void);
int tgd_power_off(void);
/* How long the session may need to wait before stopping a dji_glasses (session.c). */
long tgd_ui_settle_ms(void);
/* How long a stop may take: a UI that just started settles first (up to tgd_ui_settle_ms),
 * then apps, cores and the UI each get their bounded stop. */
#define TGD_STOP_WAIT_MS ((int)tgd_ui_settle_ms() + TG_LIMIT_STOP_TIMEOUT_MS + 6000)

/* Directory tree (tree.c). tree_dir: 0 ok, 1 mode/label not fixable (why set),
 * -1 missing / not a directory. */
int tree_dir(const char *real, mode_t mode, const char *label, int create, int check_only, char *why, size_t n);
/* Create/repair the data tree (+ per-mod dirs of x, may be NULL). 0 ok, 1 warning in err, -1 error. */
int tgd_tree_ensure(const idx_t *x, char *err, int n);
/* Same, read-only. */
int tgd_tree_check(const idx_t *x, char *err, int n);

/* The core processes and supervised mod services (cores.c), started and supervised by the
 * session. */
typedef struct tgd_core {
    char name[IDX_TOKEN];      /* for the log: "hub", "link", or mod id */
    char mod_id[IDX_TOKEN];    /* non-empty for a mod service (sets TG_MOD_ID / TG_*_DIR) */
    char version_dir[TGC_PATH_MAX];
    char path[TGC_PATH_MAX];   /* <resolved version dir>/<relpath> */
    char argv0[64];
    char arg[TGC_PATH_MAX];    /* its one argument, "" for none (the link: the version dir) */
    int enabled;               /* the index lists it, and the session isn't ending */
    int imu_stopper;           /* the hub: run its MCU stopper if it left the IMU marker */
    pid_t pid;                 /* 0 = not running */
    int64_t started, next, term_at;
    long backoff_ms;
} tgd_core;
#define TGD_CORES (3 + IDX_MAX_SERVICES)   /* hub, link, rescue, the services */
typedef struct tgd_cores { tgd_core c[TGD_CORES]; int n; } tgd_cores;
void cores_setup(tgd_cores *s, const char *version_dir, const idx_t *x);
void cores_safe_mode(int on);   /* hold the mod services back in every later cores_setup */
void cores_poll(tgd_cores *s);    /* start when due, notice a death (never blocks) */
void cores_term(tgd_cores *s);    /* SIGTERM, no more restarts (never blocks) */
void cores_term_link(tgd_cores *s);  /* the link only: before the menu's apps are stopped */
void cores_finish(tgd_cores *s);  /* wait, kill what is left, run the IMU stopper if needed (bounded) */
int cores_healthy(const tgd_cores *s, char *report, size_t n);  /* 1 when every enabled one runs (headless health) */
int cores_is_core(const tgd_cores *s, const char *exe, const char *base);  /* a supervised process (exe: its path, base: its name) */

int cmd_session(int boot, int detach, int handover);
/* selinux.c: clear the kernel's enforce flag (`tgd boot`, the host's server over ADB); `who` names
 * the caller in the log (component and prefix). 0 when the write was done, -1 (logged) when no known address matched. */
int selinux_permissive(const char *comp, const char *who);
/* 1 enforcing, 0 permissive, -1 unknown (selinux.c) */
int selinux_enforcing(void);
int cmd_commit(const char *stage, int ram, const char *id);
int cmd_finalize(const char *expect, const char *id, int arm);
/* arm/disarm boot start; -1 with err */
/* -1 with why in err where the platform has no boot start at all (TG_NO_PERSISTENT_INSTALL), else 0:
 * checked before anything that arms changes state */
int tgd_no_boot_start(char *err, size_t n);
int tgd_arm(int on, char *err, size_t n);
int cmd_rollback(const char *from, const char *id, const char *to);
int cmd_uninstall(int purge);
int cmd_leave_ram(void);
/* usb.c: the tinkerglass USB mode */
void usb_mode_start(void);   /* boot sessions: enter the mode if enabled; never blocks */
int usb_mode_enabled(void);  /* the setting (on unless state/usb_mode says off) */
int usb_mode_active(void);   /* the gadget is bound in the mode now */
int usb_old_rc_loaded(void); /* init still runs a boot.rc from before this USB layout */
int cmd_usb(const char *arg);  /* tgd usb [on|off] */

#endif
