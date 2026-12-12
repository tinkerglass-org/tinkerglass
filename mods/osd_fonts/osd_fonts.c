/*
 * osd_fonts — the flight OSD overlay in a different typeface.
 *
 * When a flight controller sends an OSD (Betaflight / INAV "custom OSD"), the goggles draw it from
 * four bitmap font atlases: MxDisplayPort{BF,INAV}{HD,Auto}Font. Each is a 16-column character grid
 * whose cell index is `code = row*16 + col`, and which of the four is used depends on the Canvas
 * layout (30x16 default / 53x20 HD) and the FC type (BF / INAV) setting.
 *
 * The UI fetches the active atlas with EwLoadResource(descriptor, vmt_ResourcesBitmap), so this mod
 * interposes that one function: for the atlas descriptors of a flight controller it has a file for,
 * it hands the engine an object whose pixels are that file's compressed stream, in place, and
 * passes every other resource through untouched. The renderer still scrolls one cell at a time, so
 * every element keeps its position.
 *
 * The files are finished atlases (.dpf, built on the host: web/atlas.ts, presets.ts): one per
 * flight controller, holding its HD and Auto sheets at exactly the stock sizes in the stock code
 * order. Nothing is decoded, composed or encoded here; a file is only checked before it is used
 * (dpf.h atlas_check), because the engine trusts a stream to the end of the frame.
 *
 *   bf_font    dji | betaflight | clarity | default | bold | digital | large | vision | inav |
 *              atkinson | uploaded
 *   inav_font  dji | inav | atkinson | uploaded
 *
 * dji serves nothing for that flight controller, which leaves its overlay byte-identical. uploaded
 * is <data>/osd_fonts-<bf|inav>.dpf, written by the app.
 *
 * A settings change shows on the next frame: the mod also wraps the DisplayPort view's config
 * handler and destructor (DuDisplayPortView_onConfigChanged, DuDisplayPortView__Done) to know the
 * live view, and asks it to re-read its atlas.
 *
 * The goggles' own OSD text (voltage, battery, timer, bitrate) is a different path, the font engine's
 * glyphs: goggles_font.c serves those from an .ofa atlas, set by `goggles_font`.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "tg.h"

TG_MOD("osd_fonts");

#include "dpf.h"

int goggles_font_init(const tg_host *host);    /* goggles_font.c */

/* ---- what we hand the engine -------------------------------------------------- */

typedef struct {                        /* ewextbmp.h XBmpFrameRes, 24 B */
    int opq_x, opq_y, opq_w, opq_h;
    unsigned int pixel1, pixel2;
} ew_frame;

typedef struct {                        /* ewextbmp.h XBmpRes, 80 B */
    unsigned int magic;
    int format;                         /* 1 = RGBA8888, straight alpha */
    int frame_w, frame_h;
    int delay, frames;
    const unsigned short *mapping;
    const ew_frame *frame_res;
    const void *pixel1, *pixel2;
    const unsigned int *clut;
    int compressed;
    const char *name;
} ew_bmp;

typedef struct {                        /* the 24-byte XVariant the UI passes to EwLoadResource */
    const void *entries;
    long count;
    long reserved;
} ew_variant;

typedef struct {                        /* one entry of that variant, 16 B */
    int lang, style;
    const void *block;
    int reserved;
} ew_entry;

typedef struct {
    ew_entry entry;
    ew_variant variant;
    ew_bmp bmp;
    ew_frame frame;
    unsigned short mapping[2];
    unsigned int clut[1];
    int served;                         /* 0: DJI's stays */
} atlas;

/* ATLASES, a new set per settings change: a new XBmpRes is what makes the engine's resource cache
 * miss. A set is never freed (an object built around it may still be drawn), nor is the pack its
 * streams live in. */
static atlas *g_at;
static const void *g_stock[ATLASES];    /* the stock descriptors, for identity */
static int g_stock_ready;

static const tg_host *H;
static const tg_display_api *g_display;   /* core.display, for ui_post */
static void *g_view;                      /* the live DisplayPort view, NULL once it is destroyed */
static unsigned g_served;

/* resolve DJI's four atlas descriptors once (their symbols are GLOBAL DEFAULT, so dlsym sees
 * them); we compare them by address to recognise the atlases the UI asks for */
static void stock_resolve(void) {
    if (g_stock_ready) return;
    g_stock_ready = 1;
    for (int k = 0; k < ATLASES; k++) {
        g_stock[k] = dlsym(RTLD_NEXT, ATLAS[k].name);
        if (!g_stock[k]) TG_LOG(H, TG_WARN, "%s not found; that atlas stays DJI's", ATLAS[k].name);
    }
}

/* the XBmpRes for sheet `s` of pack `p`: one frame, its stream read in place */
static void atlas_fill(atlas *a, int i, dpack *p, const dsheet *s) {
    a->mapping[0] = a->mapping[1] = 0xFFFF;
    a->bmp.magic = 0x626D7064u;
    a->bmp.format = 1;
    a->bmp.frame_w = s->frame_w;
    a->bmp.frame_h = s->frame_h;
    a->bmp.frames = 1;
    a->bmp.mapping = a->mapping;
    a->bmp.frame_res = &a->frame;
    a->bmp.pixel1 = p->file + s->off;
    a->bmp.pixel2 = p->file + s->off;
    a->bmp.clut = a->clut;
    a->bmp.compressed = 1;
    a->bmp.name = ATLAS[i].name;
    a->entry.block = &a->bmp;
    a->variant.entries = &a->entry;
    a->variant.count = 1;
    a->served = 1;
}

/* ---- the hooks ---------------------------------------------------------------- */

__attribute__((visibility("default"))) void *EwLoadResource(const void *res, const void *vmt) {
    static void *(*real)(const void *, const void *);
    if (!real) real = (void *(*)(const void *, const void *))dlsym(RTLD_NEXT, "EwLoadResource");
    if (!real) return 0;

    const atlas *at = __atomic_load_n(&g_at, __ATOMIC_ACQUIRE);
    if (at && res) {
        stock_resolve();
        for (int i = 0; i < ATLASES; i++) {
            if (!g_stock[i] || g_stock[i] != res) continue;
            if (!at[i].served) break;
            if (!(++g_served & 7)) TG_LOG(H, TG_INFO, "atlases served: %u", g_served);
            return real(&at[i].variant, vmt);
        }
    }
    return real(res, vmt);
}

/* The view is the only thing that knows which atlas is active, and it re-reads it through
 * DuDisplayPortView_setConfig - which its own change handler calls. We never need to create one:
 * the UI calls the handler on every config change, so this wrapper just remembers the instance
 * (until DuDisplayPortView__Done below forgets it). */
__attribute__((visibility("default"))) void DuDisplayPortView_onConfigChanged(void *view) {
    static void (*real)(void *);
    if (!real) real = (void (*)(void *))dlsym(RTLD_NEXT, "DuDisplayPortView_onConfigChanged");
    __atomic_store_n(&g_view, view, __ATOMIC_RELEASE);
    if (real) real(view);
}

/* Embedded Wizard frees the view when the OSD session ends: forget it then, so reload_on_ui never
 * calls into a destroyed object. Only the remembered one is cleared, never a newer view. */
__attribute__((visibility("default"))) void DuDisplayPortView__Done(void *view) {
    static void (*real)(void *);
    if (!real) real = (void (*)(void *))dlsym(RTLD_NEXT, "DuDisplayPortView__Done");
    void *expected = view;
    __atomic_compare_exchange_n(&g_view, &expected, NULL, 0, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
    if (real) real(view);
}

/* on the UI thread (EwLoadResource and every Embedded Wizard call must stay there): ask the view to
 * re-read its atlas, which now answers with the new pack - a new XBmpRes, so the resource cache
 * misses and the frames are decoded again instead of being served from the old surfaces */
static void reload_on_ui(void *arg) {
    (void)arg;
    void *view = __atomic_load_n(&g_view, __ATOMIC_ACQUIRE);
    void (*real)(void *) = (void (*)(void *))dlsym(RTLD_NEXT, "DuDisplayPortView_onConfigChanged");
    if (view && real) real(view);
}

/* ---- settings ------------------------------------------------------------------ */

static const char *const FC_KEY[FCS] = { "bf_font", "inav_font" };
static const char *const FC_TAG[FCS] = { "bf", "inav" };

/* The file `fc`'s setting names, checked, or NULL (dji, missing, or not usable as it is). */
static dpack *resolve(int fc, const char *files, const char *data) {
    char value[64] = "dji", path[512];
    H->cfg_get(NULL, FC_KEY[fc], value, sizeof value);
    if (!strcmp(value, "dji")) return NULL;
    int uploaded = !strcmp(value, "uploaded");
    const char *dir = uploaded ? data : files;
    if (!dir) {
        TG_LOG(H, TG_WARN, "%s=%s: no %s folder", FC_KEY[fc], value, uploaded ? "data" : "files");
        return NULL;
    }
    if (uploaded) snprintf(path, sizeof path, "%s/osd_fonts-%s.dpf", dir, FC_TAG[fc]);
    else snprintf(path, sizeof path, "%s/assets/%s-%s.dpf", dir, FC_TAG[fc], value);
    dpack *p = pack_load(path, NULL);   /* a replaced file's pack stays allocated */
    if (!p) TG_LOG(H, TG_WARN, "%s: missing or not a .dpf; DJI's atlases stay", path);
    else if (atlas_check(p, fc) != 0) TG_LOG(H, TG_WARN, "%s: not two complete %s atlases; DJI's stay", path, FC_TAG[fc]);
    else return p;
    return NULL;
}

/* 1 when anything is served */
static int apply_config(void) {
    char files[256], data[256];
    int have_files = H->path(TG_PATH_KIND_FILES, NULL, files, sizeof files) >= 0;
    int have_data = H->path(TG_PATH_KIND_DATA, NULL, data, sizeof data) >= 0;

    dpack *pick[FCS];
    for (int fc = 0; fc < FCS; fc++) pick[fc] = resolve(fc, have_files ? files : NULL, have_data ? data : NULL);
    if (!pick[FC_BF] && !pick[FC_INAV]) {
        __atomic_store_n(&g_at, NULL, __ATOMIC_RELEASE);
        TG_LOG(H, TG_INFO, "ready: DJI's own OSD atlases (nothing served)");
        return 0;
    }
    atlas *fresh = calloc(ATLASES, sizeof *fresh);
    if (!fresh) {
        __atomic_store_n(&g_at, NULL, __ATOMIC_RELEASE);
        TG_LOG(H, TG_WARN, "out of memory; DJI's atlases stay");
        return 0;
    }
    for (int i = 0; i < ATLASES; i++) {
        dpack *p = pick[ATLAS[i].fc];
        if (p) atlas_fill(&fresh[i], i, p, pack_sheet(p, ATLAS[i].name));
    }
    /* the previous set stays allocated: an object built around it may still be drawn */
    __atomic_store_n(&g_at, fresh, __ATOMIC_RELEASE);
    for (int fc = 0; fc < FCS; fc++)
        TG_LOG(H, TG_INFO, "ready: %s canvas: %s", FC_TAG[fc], pick[fc] ? pick[fc]->path : "DJI's");
    return 1;
}

__attribute__((visibility("default"))) int tg_mod_init(const tg_host *host) {
    H = host;
    g_display = H->service_get(TG_SERVICE_DISPLAY, 2);
    apply_config();
    return goggles_font_init(host);
}

/* Live: no UI restart, and the overlay changes on the next frame - the mod hands the view a new
 * atlas (see reload_on_ui). While there is no view (none seen yet, or the last one destroyed), the
 * change lands with the next OSD session instead. */
__attribute__((visibility("default"))) void tg_mod_changed(int what) {
    if (!(what & (TG_CHANGED_CONFIG | TG_CHANGED_DATA))) return;
    int was = __atomic_load_n(&g_at, __ATOMIC_ACQUIRE) != NULL;
    int now = apply_config();
    /* turned off (both dji, or nothing usable): the view still holds our last atlas, so it
     * re-reads too, and the hook now passes DJI's own descriptor through */
    if (!now && !was) return;
    if (!g_display || g_display->ui_post(reload_on_ui, NULL) < 0 ||
        !__atomic_load_n(&g_view, __ATOMIC_ACQUIRE))
        TG_LOG(H, TG_INFO, "the overlay picks this up with the next OSD session");
}
