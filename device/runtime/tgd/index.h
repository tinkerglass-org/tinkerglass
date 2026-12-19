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
 *   dir <name>                 run/<name> and data/<name> dirs to create
 *   boot_rc <relpath>          fixed rc init parses after ctl.loadrc (boot start)
 *   session ui|headless        optional; default ui (dji_glasses + preload)
 *   bypass_key <code>          optional; evdev key code for boot bypass (default TG_BYPASS_KEY_CODE)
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
    int ndirs;
    char dirs[IDX_MAX_MODS][IDX_TOKEN];
    char rc[TG_LIMIT_MAX_PATH + 1];   /* empty: no boot start */
    int headless;                      /* 0 = UI session (dji_glasses), 1 = headless */
    int bypass_key;                    /* 0 = contract default (TG_BYPASS_KEY_CODE) */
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
