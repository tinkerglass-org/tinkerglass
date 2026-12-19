/* The installed-set index: a strict, line-based file written by the host
 * planner and checked by tgd. Format (one record per line, single spaces):
 *
 *   tinkerglass-index 1
 *   version <token>
 *   id <8 hex>
 *   sdk <semver>
 *   file <relpath> <mode octal> <label exec|lib|file|config> <sha256> <size>
 *   preload <relpath>          LD_PRELOAD order; the first one is the loader
 *   mod <id> <version> <kind>
 *   service <id> <relpath>     program supervised by tgd; dropped in safe mode
 *   rescue <id> <relpath>      like service, but always-on (safe mode included): the root-ADB
 *                              channel that keeps a degraded unit reachable
 *   dir <name>                 run/<name> and data/<name> dirs to create
 *   boot_rc <relpath>          fixed rc init parses after ctl.loadrc (boot start)
 *   session ui|headless        optional; default ui (dji_glasses + preload)
 *   bypass_key <code>          optional; evdev key code for boot bypass (default TG_BYPASS_KEY_CODE)
 *   boot_attempts <safe> <max> optional; tiered bands: >=safe safe mode (mods off), >=max pause
 *   boot_trigger stanza        optional; boot start is a permanent /vendor init stanza, so
 *                              arm/disarm stay flag-only and never touch the /cache trigger
 *
 * Unknown record types, duplicates, bad paths or missing references make the
 * whole index invalid. SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef INDEX_H
#define INDEX_H

#include "tg_contract.h"

#define IDX_MAX_FILES TG_LIMIT_MAX_FILES
#define IDX_MAX_PRELOAD 32
#define IDX_MAX_MODS 64
#define IDX_MAX_SERVICES 8
#define IDX_MAX_RESCUE 2
#define IDX_TOKEN 64

typedef struct {
    char path[TG_LIMIT_MAX_PATH + 1];
    unsigned mode;
    char label[16];
    char sha[65];
    long long size;
} idx_file;

typedef struct {
    char id[IDX_TOKEN];
    char version[IDX_TOKEN];
    char kind[16];
} idx_mod;

typedef struct {
    char id[IDX_TOKEN];
    char path[TG_LIMIT_MAX_PATH + 1];
} idx_service;

typedef struct {
    char version[IDX_TOKEN];
    char id[16];
    char sdk[IDX_TOKEN];
    int nfiles;
    idx_file *files;          /* heap, IDX_MAX_FILES */
    int npreload;
    char preload[IDX_MAX_PRELOAD][TG_LIMIT_MAX_PATH + 1];
    int nmods;
    idx_mod mods[IDX_MAX_MODS];
    int nservices;
    idx_service services[IDX_MAX_SERVICES];
    int nrescue;
    idx_service rescue[IDX_MAX_RESCUE];   /* always-on cores: supervised in every band, safe mode included */
    int ndirs;
    char dirs[IDX_MAX_MODS][IDX_TOKEN];
    char rc[TG_LIMIT_MAX_PATH + 1];   /* empty: no boot start */
    int headless;                      /* 0 = UI session (dji_glasses), 1 = headless */
    int bypass_key;                    /* 0 = contract default (TG_BYPASS_KEY_CODE) */
    int boot_attempts_safe;            /* >=this: safe mode (mods off); 0 = no safe band */
    int boot_attempts_max;             /* >=this: pause; 0 = contract default (TG_LIMIT_BOOT_ATTEMPTS_MAX) */
    int boot_stanza;                   /* 1 = boot start is a permanent /vendor init stanza, not the /cache trigger */
    int safe_mode;                     /* runtime (not parsed): set at the boot gate in the safe band */
} idx_t;

/* Parse; returns 0 or -1 with a message in err. */
int idx_load(idx_t *x, const char *path, char *err, int errlen);
void idx_free(idx_t *x);
const idx_file *idx_find(const idx_t *x, const char *relpath);
/* The SELinux context for a label key, or NULL */
const char *idx_label_context(const char *key);
/* Directory name of this version under the vendor root: v<version>-<id> */
void idx_dirname(const idx_t *x, char *out, int n);

#endif
