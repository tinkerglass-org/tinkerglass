/*
 * aircraft_list — hide aircraft from the goggles' Select Aircraft list (view.h).
 *
 * The list (libew_gls.so, DuStatusMenu) reads a table of product types in the global
 * UavSwitchDataSource: its menu data source answers Size and At(row) from that table, and the
 * radio mark is the data source's ToSetUavType, a table index read through OnGet and written
 * through OnSet. All four are exported and reached through the GOT, so this preload wraps them
 * and translates between the rows it shows and table indices. The table itself stays as DJI
 * built it: an aircraft that pairs or is switched to from the remote controller is still
 * accepted, and the selected aircraft stays listed even when hidden.
 *
 * Layout of UavSwitchDataSource on 01.00.1600 (Ghidra, DuStatusMenu.c's bounds checks): the
 * selected table index at +0x230, the table int[13] at +0x238, its length at +0x26c.
 * Settings are live: they apply the next time the list opens.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <dlfcn.h>
#include <stdio.h>

#include "tg.h"
#include "view.h"

TG_MOD("aircraft_list");

#define DS_SELECTED 0x230
#define DS_TABLE 0x238
#define DS_LENGTH 0x26c

typedef int (*size_fn)(void *self);
typedef void *(*at_fn)(void *self, unsigned row);
typedef int (*get_fn)(void *ds);
typedef void (*set_fn)(void *ds, int value);
typedef void *(*auto_fn)(void *ref, void *vmt);

static const tg_host *H;
static int g_active;                 /* tg_mod_init found DJI's data source */
static unsigned g_hide;              /* view.h: bit i hides AL_TYPES[i] */
static auto_fn g_auto;               /* EwGetAutoObject */
static void *g_ds_ref, *g_ds_vmt;    /* DuStatusMenu::gUavSwitchDataSource */
static size_fn g_size;
static at_fn g_at;
static get_fn g_get;
static set_fn g_set;

/* Exported wrappers are preloaded into dji_glasses' children too, where tg_mod_init never ran:
 * resolve the real functions lazily. */
#define REAL(var, name) (var ? var : (var = (__typeof__(var))dlsym(RTLD_NEXT, name)))

static int active(void) { return __atomic_load_n(&g_active, __ATOMIC_ACQUIRE); }

static int view(void *ds, int rows[AL_LUT_MAX]) {
    const char *p = ds;
    return al_rows((const int *)(p + DS_TABLE), *(const int *)(p + DS_LENGTH), *(const int *)(p + DS_SELECTED),
                   __atomic_load_n(&g_hide, __ATOMIC_RELAXED), rows);
}

static void *data_source(void) { return g_auto(g_ds_ref, g_ds_vmt); }

__attribute__((visibility("default")))
int DuStatusMenuUavSwitchItemMenuDataSource_Size(void *self) {
    if (!REAL(g_size, "DuStatusMenuUavSwitchItemMenuDataSource_Size")) return 0;
    if (!active()) return g_size(self);
    int rows[AL_LUT_MAX];
    return view(data_source(), rows);
}

__attribute__((visibility("default")))
void *DuStatusMenuUavSwitchItemMenuDataSource_At(void *self, unsigned row) {
    if (!REAL(g_at, "DuStatusMenuUavSwitchItemMenuDataSource_At")) return NULL;
    if (active()) {
        int rows[AL_LUT_MAX];
        int k = view(data_source(), rows);
        if (row < (unsigned)k) row = (unsigned)rows[row];
    }
    return g_at(self, row);
}

__attribute__((visibility("default")))
int DuStatusMenuUavSwitchDataSource_OnGetToSetUavType(void *ds) {
    if (!REAL(g_get, "DuStatusMenuUavSwitchDataSource_OnGetToSetUavType")) return -1;
    int idx = g_get(ds);
    if (!active() || idx < 0) return idx;
    int rows[AL_LUT_MAX];
    int k = view(ds, rows);
    return al_row_of(rows, k, idx);
}

__attribute__((visibility("default")))
void DuStatusMenuUavSwitchDataSource_OnSetToSetUavType(void *ds, int value) {
    if (!REAL(g_set, "DuStatusMenuUavSwitchDataSource_OnSetToSetUavType")) return;
    if (active() && value >= 0) {
        int rows[AL_LUT_MAX];
        int k = view(ds, rows);
        if (value < k) value = rows[value];
    }
    g_set(ds, value);
}

static unsigned read_hide(void) {
    unsigned hide = 0;
    for (int i = 0; i < AL_NTYPES; i++) {
        char key[16], v[8] = "";
        snprintf(key, sizeof key, "show_%d", AL_TYPES[i]);
        H->cfg_get(NULL, key, v, sizeof v);
        if (v[0] == '0') hide |= 1u << i;
    }
    return hide;
}

static void log_hide(unsigned hide) {
    int n = 0;
    for (int i = 0; i < AL_NTYPES; i++) n += hide >> i & 1u;
    TG_LOG(H, TG_INFO, "%d of %d aircraft hidden", n, AL_NTYPES);
}

__attribute__((visibility("default"))) void tg_mod_changed(int what) {
    if (!(what & TG_CHANGED_CONFIG) || !active()) return;
    unsigned hide = read_hide();
    if (hide == __atomic_load_n(&g_hide, __ATOMIC_RELAXED)) return;
    __atomic_store_n(&g_hide, hide, __ATOMIC_RELAXED);
    log_hide(hide);
}

__attribute__((visibility("default")))
int tg_mod_init(const tg_host *host) {
    H = host;
    g_auto = (auto_fn)dlsym(RTLD_DEFAULT, "EwGetAutoObject");
    g_ds_ref = dlsym(RTLD_DEFAULT, "DuStatusMenugUavSwitchDataSource");
    g_ds_vmt = dlsym(RTLD_DEFAULT, "__vmt_DuStatusMenuUavSwitchDataSource");
    if (!g_auto || !g_ds_ref || !g_ds_vmt) {
        TG_LOG(H, TG_WARN, "DJI's aircraft list not found; it stays complete");
        return 0;   /* harmless: the stock list, not a failed start */
    }
    __atomic_store_n(&g_hide, read_hide(), __ATOMIC_RELAXED);
    __atomic_store_n(&g_active, 1, __ATOMIC_RELEASE);
    log_hide(g_hide);
    return 0;
}
