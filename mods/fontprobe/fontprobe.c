/*
 * fontprobe — logs what the Embedded Wizard renderer asks its font engine for.
 *
 * The stock UI draws its text through the bitmap font engine in
 * libewrte_gfx_soft.11.00.so. That engine's entry points are exported and called
 * through the library's PLT, so a preloaded mod can watch them without touching
 * memory: every hook here calls the real function and returns its result
 * unchanged, so the UI is byte-identical to stock. The log is the product.
 *
 *   EwFntOpen                one line per opened font resource (the XFntRes fields)
 *   EwFntGetMetrics          the metrics the renderer gets back, once per font
 *   EwFntGetGlyphMetrics     first N distinct codes per font, with their box
 *   EwFntIsGlyphAvailable    which codes the layout asks about (first N per font)
 *   EwFntLoadGlyph           which codes actually get rasterised, plus one dump of
 *                            the destination XSurfaceMemory per font
 *
 * Embedded Wizard is single-threaded, so the tables need no lock.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <dlfcn.h>

#include "tg.h"

TG_MOD("fontprobe");

#define MAX_FONTS 24
#define MAX_CODES 4096       /* per font, distinct codes remembered */

#define MAGIC_DTNF 0x666e7464u

typedef struct {
    const char *name;        /* the resource's own name pointer, stable for the process */
    unsigned opens;
    unsigned metrics_calls;
    unsigned avail_calls;
    unsigned glyph_loads;
    unsigned logged_codes;
    unsigned char seen_bucket[256];   /* code >> 8, to log each range once */
    int mem_dumped;
    unsigned short codes[MAX_CODES];
    unsigned ncodes;
} probe_font;

static const tg_host *H;
static int g_enabled;
static unsigned g_max_codes = 512;
static probe_font g_fonts[MAX_FONTS];
static int g_nfonts;
static int g_resolve_failed;

/* The font resource, as the engine sees it (structure XFntRes). */
typedef struct {
    unsigned magic, ascent, descent, leading, colors, glyphs;
    const void *table, *pixels, *kern_codes, *kern_values;
    unsigned short defchar;
    const char *name;
} ew_fnt_res;

/* The renderer's glyph destination (structure XSurfaceMemory). */
typedef struct {
    void *pixel1;
    int pitch1x, pitch1y;
    void *pixel2;
    int pitch2x, pitch2y;
    const unsigned *clut;
} ew_surface_memory;

static probe_font *font_for(const void *handle) {
    const ew_fnt_res *res = handle;
    if (!res || res->magic != MAGIC_DTNF || !res->name) return NULL;
    for (int i = 0; i < g_nfonts; i++)
        if (g_fonts[i].name == res->name) return &g_fonts[i];
    if (g_nfonts >= MAX_FONTS) return NULL;
    probe_font *f = &g_fonts[g_nfonts++];
    f->name = res->name;
    return f;
}

static int first_code(probe_font *f, unsigned short code) {
    for (unsigned i = 0; i < f->ncodes; i++)
        if (f->codes[i] == code) return 0;
    if (f->ncodes < MAX_CODES) f->codes[f->ncodes++] = code;
    return 1;
}

/* ---- the engine entry points ------------------------------------------------ */

__attribute__((visibility("default"))) unsigned long EwFntOpen(const void *res) {
    static unsigned long (*real)(const void *);
    if (!real) real = (unsigned long (*)(const void *))dlsym(RTLD_NEXT, "EwFntOpen");
    if (!real) g_resolve_failed = 1;

    if (g_enabled) {
        const ew_fnt_res *r = res;
        if (r && r->magic == MAGIC_DTNF) {
            probe_font *f = font_for(res);
            if (f) f->opens++;
            TG_LOG(H, TG_INFO,
                   "open %s ascent=%u descent=%u leading=%u colors=%u glyphs=%u defchar=%u"
                   " table=%p pixels=%p",
                   r->name ? r->name : "(unnamed)", r->ascent, r->descent, r->leading,
                   r->colors, r->glyphs, r->defchar, r->table, r->pixels);
        } else {
            TG_LOG(H, TG_WARN, "open of a non-dtnf resource %p", res);
        }
    }
    return real ? real(res) : 0;
}

__attribute__((visibility("default"))) int EwFntGetMetrics(void *handle, int *ascent, int *descent,
                                                           int *leading, unsigned short *defchar) {
    static int (*real)(void *, int *, int *, int *, unsigned short *);
    if (!real) real = (int (*)(void *, int *, int *, int *, unsigned short *))dlsym(RTLD_NEXT, "EwFntGetMetrics");
    if (!real) { g_resolve_failed = 1; return 0; }

    int rc = real(handle, ascent, descent, leading, defchar);
    if (g_enabled && rc) {
        probe_font *f = font_for(handle);
        if (f && f->metrics_calls++ == 0)
            TG_LOG(H, TG_INFO, "metrics %s ascent=%d descent=%d leading=%d defchar=%u", f->name,
                   ascent ? *ascent : -1, descent ? *descent : -1, leading ? *leading : -1,
                   defchar ? *defchar : 0);
    }
    return rc;
}

__attribute__((visibility("default"))) int EwFntGetGlyphMetrics(void *handle, unsigned short code,
                                                                int *ox, int *oy, int *w, int *h,
                                                                int *advance) {
    static int (*real)(void *, unsigned short, int *, int *, int *, int *, int *);
    if (!real) real = (int (*)(void *, unsigned short, int *, int *, int *, int *, int *))dlsym(RTLD_NEXT, "EwFntGetGlyphMetrics");
    if (!real) { g_resolve_failed = 1; return 0; }

    int rc = real(handle, code, ox, oy, w, h, advance);
    if (g_enabled && rc) {
        probe_font *f = font_for(handle);
        if (f && f->logged_codes < g_max_codes && first_code(f, code)) {
            f->logged_codes++;
            TG_LOG(H, TG_DEBUG, "glyph %s code=0x%04x ox=%d oy=%d w=%d h=%d advance=%d", f->name,
                   code, ox ? *ox : 0, oy ? *oy : 0, w ? *w : 0, h ? *h : 0, advance ? *advance : 0);
        }
    }
    return rc;
}

__attribute__((visibility("default"))) int EwFntIsGlyphAvailable(void *handle, unsigned short code) {
    static int (*real)(void *, unsigned short);
    if (!real) real = (int (*)(void *, unsigned short))dlsym(RTLD_NEXT, "EwFntIsGlyphAvailable");
    if (!real) { g_resolve_failed = 1; return 0; }

    int rc = real(handle, code);
    if (g_enabled) {
        probe_font *f = font_for(handle);
        if (f && f->avail_calls++ == 0)
            TG_LOG(H, TG_INFO, "layout asks about %s (first code 0x%04x, available=%d)", f->name, code, rc);
    }
    return rc;
}

__attribute__((visibility("default"))) int EwFntLoadGlyph(void *handle, unsigned short code,
                                                          void *memory) {
    static int (*real)(void *, unsigned short, void *);
    if (!real) real = (int (*)(void *, unsigned short, void *))dlsym(RTLD_NEXT, "EwFntLoadGlyph");
    if (!real) { g_resolve_failed = 1; return 0; }

    probe_font *f = g_enabled ? font_for(handle) : NULL;
    if (f) {
        f->glyph_loads++;
        /* every 1024 loads: the timestamps show whether the renderer caches glyphs */
        if (!(f->glyph_loads & 1023))
            TG_LOG(H, TG_INFO, "loads %s total=%u", f->name, f->glyph_loads);
        unsigned bucket = code >> 8;
        if (!f->seen_bucket[bucket]) {
            f->seen_bucket[bucket] = 1;
            TG_LOG(H, TG_INFO, "draw %s code=0x%04x (first in range 0x%02x00)", f->name, code, bucket);
        }
        if (!f->mem_dumped && memory) {
            const ew_surface_memory *m = memory;
            f->mem_dumped = 1;
            TG_LOG(H, TG_INFO, "surface %s pixel1=%p pitch1x=%d pitch1y=%d pixel2=%p pitch2x=%d"
                               " pitch2y=%d clut=%p clut0=%08x",
                   f->name, m->pixel1, m->pitch1x, m->pitch1y, m->pixel2, m->pitch2x, m->pitch2y,
                   (const void *)m->clut, m->clut ? m->clut[0] : 0);
        }
    }
    return real(handle, code, memory);
}

/* ---- lifecycle -------------------------------------------------------------- */

__attribute__((visibility("default"))) int tg_mod_init(const tg_host *host) {
    H = host;
    char v[16];

    g_enabled = !(H->cfg_get(NULL, "enabled", v, sizeof v) > 0) || !(v[0] == '0' || v[0] == 'f');
    int n = H->cfg_get(NULL, "max_codes", v, sizeof v);
    if (n > 0) {
        unsigned long parsed = 0;
        for (int i = 0; i < n && v[i] >= '0' && v[i] <= '9'; i++) parsed = parsed * 10 + (v[i] - '0');
        if (parsed) g_max_codes = parsed < MAX_CODES ? (unsigned)parsed : MAX_CODES;
    }

    TG_LOG(H, TG_INFO, "ready: enabled=%d max_codes=%u (pass-through only)", g_enabled, g_max_codes);
    return 0;
}
