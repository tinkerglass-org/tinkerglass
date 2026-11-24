/*
 * gen — generated backgrounds, see gen.h.
 *
 * Every preset is dark and calm: the stock UI draws white text and its menus
 * straight on the picture (the menu column on the left, the status on the
 * right and along the bottom), and OLED pixels that are dark draw little
 * power. Smooth fields (noise for haze, clouds, terrain) are evaluated on a
 * coarse grid and interpolated (Catmull-Rom), stars are a list splatted strip
 * by strip, and a fine monochrome grain hides 8-bit banding in the gradients.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include "gen.h"

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "jpeg.h"

/* no fused multiply-add: the goggles' clang would otherwise fuse a*b+c and
 * round differently from the host (mod.json passes -ffp-contract=off too) */
#ifdef __clang__
#pragma STDC FP_CONTRACT OFF
#endif

enum { P_TINKERGLASS, P_DUSK, P_AURORA, P_STARS, P_CONTOURS, P_GRAPHITE, P_COUNT };

static const struct { const char *name, *slug; } PRESETS[P_COUNT] = {
    [P_TINKERGLASS] = { "tinkerglass", "tinkerglass" }, [P_DUSK] = { "Dusk", "dusk" },
    [P_AURORA] = { "Aurora", "aurora" },       [P_STARS] = { "Stars", "stars" },
    [P_CONTOURS] = { "Contours", "contours" }, [P_GRAPHITE] = { "Graphite", "graphite" },
};

int bg_preset_count(void) { return P_COUNT; }
const char *bg_preset_name(int p) { return p >= 0 && p < P_COUNT ? PRESETS[p].name : NULL; }
const char *bg_preset_slug(int p) { return p >= 0 && p < P_COUNT ? PRESETS[p].slug : NULL; }
int bg_preset_find(const char *name) {
    for (int p = 0; name && p < P_COUNT; p++)
        if (!strcmp(name, PRESETS[p].name)) return p;
    return -1;
}

/* ---- math: hashes, noise, interpolation ----------------------------------- */

typedef struct { float r, g, b; } col;

static inline uint32_t mix32(uint32_t h) {
    h ^= h >> 16;
    h *= 0x7feb352du;
    h ^= h >> 15;
    h *= 0x846ca68bu;
    h ^= h >> 16;
    return h;
}
static inline uint32_t hash2(int x, int y, uint32_t seed) {
    return mix32((uint32_t)x * 0x9e3779b1u + mix32((uint32_t)y ^ (seed * 0x85ebca6bu)));
}
static inline float u01(uint32_t h) { return (float)(h >> 8) * (1.0f / 16777216.0f); }
static inline int ifloor(float x) {
    int i = (int)x;
    return (float)i > x ? i - 1 : i;
}
static inline float clampf(float x, float a, float b) { return x < a ? a : x > b ? b : x; }
static inline float lerp(float a, float b, float t) { return a + (b - a) * t; }
static inline float smooth(float e0, float e1, float x) {
    float t = clampf((x - e0) / (e1 - e0), 0.0f, 1.0f);
    return t * t * (3.0f - 2.0f * t);
}
static inline float sq(float x) { return x * x; }
/* a bell: 1 at 0, 1/2 at |x| = 0.64 w, falling like 1/x^4 (no exp in sight) */
static inline float bell(float x, float w) {
    float t = 1.0f + sq(x / w);
    return 1.0f / (t * t);
}
/* exp(-x) for x >= 0, close enough for light falling off */
static inline float fall(float x) { return 1.0f / (1.0f + x + 0.5f * x * x + (1.0f / 6.0f) * x * x * x); }
static inline col mixc(col a, col b, float t) { return (col){ lerp(a.r, b.r, t), lerp(a.g, b.g, t), lerp(a.b, b.b, t) }; }
static inline col scalec(col a, float k) { return (col){ a.r * k, a.g * k, a.b * k }; }
static inline void addc(float *o, col c, float k) {
    o[0] += c.r * k;
    o[1] += c.g * k;
    o[2] += c.b * k;
}
static inline void setc(float *o, col c) {
    o[0] = c.r;
    o[1] = c.g;
    o[2] = c.b;
}

static inline float grad(uint32_t h, float x, float y) {
    switch (h >> 29) {
    case 0: return x + y;
    case 1: return y - x;
    case 2: return x - y;
    case 3: return -x - y;
    case 4: return x;
    case 5: return -x;
    case 6: return y;
    default: return -y;
    }
}
static inline float fade(float t) { return t * t * t * (t * (t * 6.0f - 15.0f) + 10.0f); }

/* gradient noise, about -1..1 */
static float gnoise(float x, float y, uint32_t seed) {
    int ix = ifloor(x), iy = ifloor(y);
    float fx = x - (float)ix, fy = y - (float)iy, u = fade(fx), v = fade(fy);
    float a = grad(hash2(ix, iy, seed), fx, fy), b = grad(hash2(ix + 1, iy, seed), fx - 1.0f, fy);
    float c = grad(hash2(ix, iy + 1, seed), fx, fy - 1.0f), d = grad(hash2(ix + 1, iy + 1, seed), fx - 1.0f, fy - 1.0f);
    return lerp(lerp(a, b, u), lerp(c, d, u), v);
}

/* fractal sum, each octave twice the frequency, rotated, half the weight */
static float fbm(float x, float y, int octaves, uint32_t seed) {
    float s = 0.0f, a = 1.0f, norm = 0.0f;
    for (int i = 0; i < octaves; i++) {
        s += a * gnoise(x, y, seed + (uint32_t)i);
        norm += a;
        float nx = 1.6f * x - 1.2f * y + 3.1f, ny = 1.2f * x + 1.6f * y + 1.7f;
        x = nx;
        y = ny;
        a *= 0.5f;
    }
    return s / norm;
}

/* A smooth field sampled every `step` pixels and interpolated (Catmull-Rom).
 * Grid point i, j sits at pixel ((i - 1) * step, (j - 1) * step). */
typedef struct {
    int gw, gh, step;
    float *v, *col;
} field;

typedef float (*field_fn)(float u, float v);   /* u, v: pixel / picture height */

static int field_make(field *f, int w, int h, int step, field_fn fn) {
    f->step = step;
    f->gw = w / step + 4;
    f->gh = h / step + 4;
    f->v = malloc(sizeof(float) * (size_t)f->gw * (size_t)f->gh);
    f->col = malloc(sizeof(float) * (size_t)f->gw);
    if (!f->v || !f->col) return -1;
    float inv = 1.0f / (float)h;
    for (int j = 0; j < f->gh; j++)
        for (int i = 0; i < f->gw; i++)
            f->v[j * f->gw + i] = fn((float)((i - 1) * step) * inv, (float)((j - 1) * step) * inv);
    return 0;
}

static void field_free(field *f) {
    free(f->v);
    free(f->col);
}

static inline void cr_weights(float t, float w[4]) {
    float t2 = t * t, t3 = t2 * t;
    w[0] = 0.5f * (-t3 + 2.0f * t2 - t);
    w[1] = 0.5f * (3.0f * t3 - 5.0f * t2 + 2.0f);
    w[2] = 0.5f * (-3.0f * t3 + 4.0f * t2 + t);
    w[3] = 0.5f * (t3 - t2);
}

/* one line (0 <= y < h) of the field */
static void field_row(const field *f, int y, float *out, int w) {
    int j = y / f->step;
    float wy[4];
    cr_weights((float)(y - j * f->step) / (float)f->step, wy);
    const float *r = f->v + (size_t)j * f->gw;   /* rows j .. j+3 = pixel rows (j-1 .. j+2) * step */
    for (int i = 0; i < f->gw; i++)
        f->col[i] = wy[0] * r[i] + wy[1] * r[i + f->gw] + wy[2] * r[i + 2 * f->gw] + wy[3] * r[i + 3 * f->gw];
    for (int x0 = 0, i = 0; x0 < w; x0 += f->step, i++)
        for (int k = 0; k < f->step && x0 + k < w; k++) {
            float wx[4];
            cr_weights((float)k / (float)f->step, wx);
            out[x0 + k] = wx[0] * f->col[i] + wx[1] * f->col[i + 1] + wx[2] * f->col[i + 2] + wx[3] * f->col[i + 3];
        }
}

/* ---- the generator --------------------------------------------------------- */

typedef struct { float x, y, r, k; col c; } star;

struct bg_gen {
    int preset, w, h;
    float grain;          /* monochrome grain, +-levels (triangular) */
    field f[2];
    int nf;
    float *col[6];        /* per-column values */
    float *tmp[4];        /* scratch lines */
    star *stars;
    int nstars, first;
    float *acc;           /* JPG_STRIP lines of RGB */
    void (*draw)(bg_gen *g, int y, float *o);
};

/* the tinkerglass mark's colours: the app's accent (#5fd4c4) on deep ink */
static const col ACCENT = { 95.0f, 212.0f, 196.0f };

/* -- tinkerglass: the mark (a ring with a dot) in the middle, softly lit ------- */

static float haze_ep(float u, float v) { return fbm(u * 1.4f, v * 1.4f, 3, 11); }

static void draw_tinkerglass(bg_gen *g, int y, float *o) {
    const col edge = { 4.0f, 9.0f, 11.0f }, mid = { 12.0f, 33.0f, 37.0f };
    const col ink = scalec(ACCENT, 0.40f);
    float H = (float)g->h, cx = 0.5f * (float)g->w, cy = 0.5f * H;
    float R = 0.135f * H, half = 0.018f * H, dot = 0.048f * H;
    float dy = (float)y - cy;
    field_row(&g->f[0], y, g->tmp[0], g->w);
    for (int x = 0; x < g->w; x++, o += 3) {
        float dx = (float)x - cx, d = __builtin_sqrtf(dx * dx + dy * dy);
        float r = d / H;
        col c = mixc(edge, mid, bell(r, 0.50f));
        c = scalec(c, 1.0f + 0.10f * g->tmp[0][x]);
        setc(o, c);
        float e = (d > R ? d - R : R - d) - half;     /* pixels outside the ring's stroke */
        float glow = 0.16f * bell(e > 0.0f ? e : 0.0f, 0.05f * H) + 0.05f * bell(d, 0.40f * H);
        addc(o, ACCENT, glow);
        float a = clampf(0.5f - e, 0.0f, 1.0f), ad = clampf(0.5f - (d - dot), 0.0f, 1.0f);
        a = a > ad ? a : ad;
        if (a > 0.0f) {
            col m = scalec(ink, 1.0f - 0.18f * (dx + dy) / (R + half));   /* lit from the top left */
            o[0] = lerp(o[0], m.r, a);
            o[1] = lerp(o[1], m.g, a);
            o[2] = lerp(o[2], m.b, a);
        }
    }
}

/* -- Dusk: the sky after sunset, layered haze --------------------------------- */

static float haze_dusk(float u, float v) { return fbm(u * 1.1f, v * 4.5f, 4, 21); }

static void draw_dusk(bg_gen *g, int y, float *o) {
    static const struct { float at; col c; } STOPS[] = {
        { 0.00f, { 6.0f, 9.0f, 26.0f } },  { 0.45f, { 22.0f, 20.0f, 50.0f } },
        { 0.78f, { 52.0f, 30.0f, 62.0f } }, { 1.00f, { 70.0f, 36.0f, 54.0f } },
    };
    float H = (float)g->h, v = (float)y / H;
    int s = 0;
    while (s < 2 && v > STOPS[s + 1].at) s++;
    col sky = mixc(STOPS[s].c, STOPS[s + 1].c, smooth(STOPS[s].at, STOPS[s + 1].at, v));
    const col warm = { 120.0f, 54.0f, 46.0f };
    field_row(&g->f[0], y, g->tmp[0], g->w);
    for (int x = 0; x < g->w; x++, o += 3) {
        float u = (float)x / H, n = g->tmp[0][x];
        col c = scalec(sky, 1.0f + 0.16f * n * smooth(0.15f, 0.9f, v));
        setc(o, c);
        /* the last light, low and left of the middle */
        addc(o, warm, 0.30f * bell(u - 0.62f, 0.55f) * bell(v - 1.02f, 0.22f));
    }
}

/* -- Aurora: curtains of light over a night sky -------------------------------- */

#define AU_CURTAINS 2
/* A curtain is a band of light along its own length s, which folds: s runs
 * ahead of x or falls behind it, so where the curtain turns towards the
 * viewer its rays crowd together and it is brighter. The lower edge wanders
 * with s (slow and quick swings) and bows over the width; the two curtains
 * differ in height, bow and pace. Heights in picture heights from the top. */
static const struct {
    float edge, bow;                  /* lower edge: mean height, bow over the width (> 0: up in the middle) */
    float swing[3][3];                /* and three slow swings along the curtain: amplitude, cycles, phase */
    float ripple, fold, height, k;    /* quick wander; how far s strays from x; how high the rays reach; brightness */
    float from, to;                   /* where it shows, in widths */
    uint32_t seed;
} AU[AU_CURTAINS] = {
    { 0.60f, 0.04f, { { 0.050f, 0.42f, 0.10f }, { 0.032f, 0.97f, 0.55f }, { 0.016f, 2.10f, 0.30f } },
      0.022f, 0.20f, 0.24f, 0.50f, -0.10f, 0.86f, 31 },
    { 0.31f, -0.05f, { { 0.040f, 0.61f, 0.80f }, { 0.024f, 1.37f, 0.15f }, { 0.012f, 2.90f, 0.60f } },
      0.018f, 0.14f, 0.15f, 0.26f, 0.28f, 1.10f, 37 },
};

/* a smooth wave of period 1 shaped like a sine (a triangle eased by a cubic), no libm */
static float wave(float x) {
    float t = x - (float)ifloor(x);
    float a = t < 0.5f ? t * 4.0f - 1.0f : 3.0f - t * 4.0f;   /* triangle, -1..1 */
    return 0.5f * a * (3.0f - a * a);
}

static float au_s(int c, float u) { return u + AU[c].fold * gnoise(u * 2.3f, 0.5f, AU[c].seed + 1); }

static int prep_aurora(bg_gen *g) {
    float H = (float)g->h, aspect = (float)g->w / H;
    for (int c = 0; c < AU_CURTAINS; c++) {
        float *base = g->col[3 * c] = malloc(sizeof(float) * (size_t)g->w);
        float *ray = g->col[3 * c + 1] = malloc(sizeof(float) * (size_t)g->w);
        float *bright = g->col[3 * c + 2] = malloc(sizeof(float) * (size_t)g->w);
        if (!base || !ray || !bright) return -1;
        for (int x = 0; x < g->w; x++) {
            float u = (float)x / H, a = 2.0f * u / aspect - 1.0f;
            float s = au_s(c, u), ds = (au_s(c, u + 1.0f / H) - s) * H;   /* curtain length per pixel */
            float e = AU[c].edge - AU[c].bow * (1.0f - a * a) - AU[c].ripple * fbm(s * 4.0f, 0.6f, 2, AU[c].seed + 3);
            for (int k = 0; k < 3; k++) e -= AU[c].swing[k][0] * wave(s * AU[c].swing[k][1] + AU[c].swing[k][2]);
            base[x] = H * e;
            /* rays: fine streaks along the curtain */
            ray[x] = smooth(0.2f, 0.8f, 0.5f + 0.5f * fbm(s * 50.0f, 0.71f, 3, AU[c].seed + 5));
            /* brighter where it folds (more curtain per column), fading in and out along its length */
            float dens = clampf(ds < 0.0f ? -ds : ds, 0.35f, 2.4f);
            float w = u / aspect;
            float span = smooth(0.25f, 0.75f, 0.5f + 0.6f * fbm(s * 1.7f, 0.13f, 3, AU[c].seed + 9)) *
                         smooth(AU[c].from, AU[c].from + 0.15f, w) * (1.0f - smooth(AU[c].to - 0.15f, AU[c].to, w));
            float knots = smooth(0.15f, 0.85f, 0.5f + 0.6f * fbm(s * 5.0f, 0.91f, 2, AU[c].seed + 11));
            bright[x] = span * (0.40f + 0.60f * dens) * (0.55f + 0.45f * knots);
        }
    }
    return 0;
}

static void draw_aurora(bg_gen *g, int y, float *o) {
    const col top = { 2.0f, 4.0f, 10.0f }, low = { 6.0f, 13.0f, 22.0f };
    const col green = { 50.0f, 225.0f, 150.0f }, violet = { 105.0f, 70.0f, 200.0f }, pink = { 190.0f, 60.0f, 140.0f };
    float H = (float)g->h, v = (float)y / H;
    col sky = mixc(top, low, smooth(0.0f, 1.0f, v));
    for (int x = 0; x < g->w; x++, o += 3) {
        setc(o, sky);
        for (int c = 0; c < AU_CURTAINS; c++) {
            const float *base = g->col[3 * c], *ray = g->col[3 * c + 1], *bright = g->col[3 * c + 2];
            float d = base[x] - (float)y;                           /* above the lower edge */
            float hc = AU[c].height * H * (0.5f + ray[x]);          /* bright rays reach higher */
            float up = d > 0.0f ? d : 0.0f, t = clampf(up / hc, 0.0f, 1.0f);
            /* a soft lower edge, a bright hem just above it, rays fading upwards */
            float p = smooth(-0.016f * H, 0.004f * H, d) * (0.65f * fall(up / (0.020f * H)) + 0.35f * fall(up / hc * 3.0f));
            float rays = lerp(0.45f + 0.55f * ray[x], ray[x], t);  /* higher up only the rays remain */
            col tint = mixc(green, violet, smooth(0.1f, 0.9f, t));
            float k = AU[c].k * bright[x];
            addc(o, tint, k * p * rays);
            addc(o, pink, k * 0.22f * bell(d + 0.004f * H, 0.006f * H) * rays);   /* a faint pink fringe under the hem */
            addc(o, green, k * 0.05f * bell(d - 0.01f * H, 0.14f * H));   /* a wide, faint glow, also below */
        }
    }
}

/* -- Stars: a quiet starfield with a faint band of the Milky Way --------------- */

static float band_noise(float u, float v) { return fbm(u * 4.5f, v * 4.5f, 5, 41); }

static int star_cmp(const void *a, const void *b) {
    const star *s = a, *t = b;
    if (s->y != t->y) return s->y < t->y ? -1 : 1;
    return s->x < t->x ? -1 : s->x > t->x ? 1 : 0;
}

/* distance from the band's middle line, in picture heights */
static inline float band_dist(float u, float v, float aspect) {
    /* from (0, 0.92) to (aspect, 0.12) */
    float ax = aspect, ay = -0.80f, len = __builtin_sqrtf(ax * ax + ay * ay);
    return ((u - 0.0f) * ay - (v - 0.92f) * ax) / len;
}

static int prep_stars(bg_gen *g, float density, float band) {
    const int cell = 24;
    float H = (float)g->h, aspect = (float)g->w / H;
    int cw = (g->w + cell - 1) / cell, ch = (g->h + cell - 1) / cell;
    g->stars = malloc(sizeof(star) * (size_t)cw * (size_t)ch * 2);
    if (!g->stars) return -1;
    const col cool = { 170.0f, 195.0f, 255.0f }, warm = { 255.0f, 215.0f, 175.0f }, white = { 235.0f, 240.0f, 255.0f };
    for (int j = 0; j < ch; j++)
        for (int i = 0; i < cw; i++)
            for (int k = 0; k < 2; k++) {
                uint32_t h = hash2(i, j, 101u + (uint32_t)k);
                float x = ((float)i + u01(mix32(h ^ 1u))) * (float)cell, y = ((float)j + u01(mix32(h ^ 2u))) * (float)cell;
                float inband = bell(band_dist(x / H, y / H, aspect), 0.10f);
                float p = k ? band * inband : density;
                if (u01(h) >= p || x >= (float)g->w || y >= (float)g->h) continue;
                float b = u01(mix32(h ^ 3u)), b5 = b * b * b * b * b;
                star *s = &g->stars[g->nstars++];
                s->x = x;
                s->y = y;
                s->k = (k ? 0.10f : 0.14f) + 0.85f * b5 * b;
                s->r = 0.9f + 1.6f * b5;
                float t = u01(mix32(h ^ 4u));
                s->c = t < 0.5f ? mixc(cool, white, t * 2.0f) : mixc(white, warm, (t - 0.5f) * 2.0f);
            }
    qsort(g->stars, (size_t)g->nstars, sizeof(star), star_cmp);
    return 0;
}

static void draw_stars(bg_gen *g, int y, float *o) {
    const col top = { 2.0f, 3.0f, 9.0f }, low = { 6.0f, 9.0f, 20.0f };
    const col dust = { 30.0f, 32.0f, 62.0f }, glow = { 52.0f, 40.0f, 70.0f };
    float H = (float)g->h, v = (float)y / H, aspect = (float)g->w / H;
    col sky = mixc(top, low, smooth(0.0f, 1.0f, v));
    field_row(&g->f[0], y, g->tmp[0], g->w);
    for (int x = 0; x < g->w; x++, o += 3) {
        float u = (float)x / H, d = band_dist(u, v, aspect);
        float n = g->tmp[0][x], band = bell(d + 0.03f * n, 0.10f);
        band *= 1.0f - 0.45f * bell(d - 0.02f + 0.05f * n, 0.05f);   /* a dark lane of dust */
        setc(o, sky);
        addc(o, dust, band * clampf(0.5f + 1.1f * n, 0.0f, 1.4f));
        addc(o, glow, 0.35f * band * bell(u - 0.55f * aspect, 0.45f));
    }
}

#define STAR_REACH 4   /* pixels a star's splat reaches */

static void splat_stars(bg_gen *g, int y0, int rows) {
    while (g->first < g->nstars && g->stars[g->first].y < (float)(y0 - STAR_REACH)) g->first++;
    for (int i = g->first; i < g->nstars && g->stars[i].y < (float)(y0 + rows + STAR_REACH); i++) {
        const star *s = &g->stars[i];
        int x0 = ifloor(s->x) - STAR_REACH, x1 = ifloor(s->x) + STAR_REACH;
        for (int y = y0; y < y0 + rows; y++)
            for (int x = x0 < 0 ? 0 : x0; x <= x1 && x < g->w; x++) {
                float dx = (float)x + 0.5f - s->x, dy = (float)y + 0.5f - s->y;
                float q = 1.0f - (dx * dx + dy * dy) / (s->r * s->r);
                if (q <= 0.0f) continue;
                addc(g->acc + ((size_t)(y - y0) * g->w + x) * 3, s->c, s->k * q * q * q);
            }
    }
}

/* -- Contours: a topographic map, thin lines over a gently shaded terrain ------ */

#define CT_LEVELS 15.0f

static float terrain(float u, float v) { return fbm(u * 1.5f, v * 1.5f, 4, 51); }

static void draw_contours(bg_gen *g, int y, float *o) {
    const col low = { 7.0f, 13.0f, 18.0f }, high = { 14.0f, 26.0f, 28.0f };
    const col line = { 52.0f, 96.0f, 100.0f };
    float *up = g->tmp[0], *mid = g->tmp[1], *dn = g->tmp[2];
    field_row(&g->f[0], y > 0 ? y - 1 : y, up, g->w);
    field_row(&g->f[0], y, mid, g->w);
    field_row(&g->f[0], y < g->h - 1 ? y + 1 : y, dn, g->w);
    float H = (float)g->h, v = (float)y / H;
    for (int x = 0; x < g->w; x++, o += 3) {
        float h = mid[x];
        float gx = 0.5f * (mid[x < g->w - 1 ? x + 1 : x] - mid[x > 0 ? x - 1 : x]), gy = 0.5f * (dn[x] - up[x]);
        float hn = clampf(0.5f + 0.9f * h, 0.0f, 1.0f);
        col c = mixc(low, high, hn);
        c = scalec(c, 1.0f - 0.15f * v + clampf(-(gx + gy) * 0.18f * H, -0.12f, 0.12f));   /* light from the top left */
        setc(o, c);
        float t = (h + 1.0f) * CT_LEVELS, k = (float)ifloor(t + 0.5f);
        float dist = t - k < 0.0f ? k - t : t - k;                          /* to the nearest line, in levels */
        float slope = __builtin_sqrtf(gx * gx + gy * gy) * CT_LEVELS + 1e-6f;   /* levels per pixel */
        float px = dist / slope;
        int index = ((int)k % 5) == 0;
        float half = index ? 1.0f : 0.6f;
        float a = (1.0f - smooth(half - 0.6f, half + 0.6f, px)) * (index ? 0.85f : 0.55f);
        a *= smooth(0.0f, 0.6f, 0.6f / (slope + 0.05f));   /* steep slopes: lines too dense, let them fade */
        o[0] = lerp(o[0], line.r, a);
        o[1] = lerp(o[1], line.g, a);
        o[2] = lerp(o[2], line.b, a);
    }
}

/* -- Graphite: neutral dark grey, soft light, film grain ----------------------- */

static float mottle(float u, float v) { return fbm(u * 2.2f, v * 2.2f, 3, 61); }

static void draw_graphite(bg_gen *g, int y, float *o) {
    const col base = { 20.0f, 22.0f, 25.0f };
    float H = (float)g->h, v = (float)y / H, aspect = (float)g->w / H;
    field_row(&g->f[0], y, g->tmp[0], g->w);
    for (int x = 0; x < g->w; x++, o += 3) {
        float u = (float)x / H;
        float light = 1.0f + 0.45f * bell(u - 0.25f * aspect, 0.9f) * bell(v - 0.1f, 0.7f);
        float vig = 1.0f - 0.35f * (1.0f - bell(u - 0.5f * aspect, 1.0f) * bell(v - 0.5f, 0.75f));
        setc(o, scalec(base, light * vig * (1.0f + 0.06f * g->tmp[0][x])));
    }
}

/* ---- strips ------------------------------------------------------------------ */

bg_gen *bg_gen_new(int preset, int w, int h) {
    if (preset < 0 || preset >= P_COUNT || w < 16 || h < 16 || w > 8192 || h > 8192) return NULL;
    bg_gen *g = calloc(1, sizeof *g);
    if (!g) return NULL;
    g->preset = preset;
    g->w = w;
    g->h = h;
    g->grain = 1.2f;
    int bad = !(g->acc = malloc(sizeof(float) * (size_t)w * JPG_STRIP * 3));
    for (int i = 0; i < 4; i++) bad |= !(g->tmp[i] = malloc(sizeof(float) * (size_t)w));
    if (!bad) switch (preset) {
    case P_TINKERGLASS:
        g->draw = draw_tinkerglass;
        g->nf = 1;
        bad = field_make(&g->f[0], w, h, 16, haze_ep);
        break;
    case P_DUSK:
        g->draw = draw_dusk;
        g->grain = 1.6f;
        g->nf = 1;
        bad = field_make(&g->f[0], w, h, 8, haze_dusk);
        break;
    case P_AURORA:
        g->draw = draw_aurora;
        bad = prep_aurora(g) || prep_stars(g, 0.22f, 0.0f);
        break;
    case P_STARS:
        g->draw = draw_stars;
        g->nf = 1;
        bad = field_make(&g->f[0], w, h, 8, band_noise) || prep_stars(g, 0.42f, 0.55f);
        break;
    case P_CONTOURS:
        g->draw = draw_contours;
        g->nf = 1;
        bad = field_make(&g->f[0], w, h, 4, terrain);
        break;
    case P_GRAPHITE:
        g->draw = draw_graphite;
        g->grain = 2.2f;
        g->nf = 1;
        bad = field_make(&g->f[0], w, h, 16, mottle);
        break;
    }
    if (bad) {
        bg_gen_free(g);
        return NULL;
    }
    return g;
}

void bg_gen_free(bg_gen *g) {
    if (!g) return;
    for (int i = 0; i < 2; i++) field_free(&g->f[i]);
    for (int i = 0; i < 6; i++) free(g->col[i]);
    for (int i = 0; i < 4; i++) free(g->tmp[i]);
    free(g->stars);
    free(g->acc);
    free(g);
}

void bg_gen_rows(void *gen, int y0, int rows, unsigned char *rgb) {
    bg_gen *g = gen;
    for (int r = 0; r < rows; r++) g->draw(g, y0 + r, g->acc + (size_t)r * g->w * 3);
    if (g->stars) splat_stars(g, y0, rows);
    /* grain: triangular noise, the same on all three channels, then to 8 bits */
    for (int r = 0; r < rows; r++) {
        const float *a = g->acc + (size_t)r * g->w * 3;
        unsigned char *p = rgb + (size_t)r * g->w * 3;
        for (int x = 0; x < g->w; x++) {
            uint32_t h = hash2(x, y0 + r, 7);
            float n = ((float)(h & 0xFFFF) + (float)(h >> 16)) * (1.0f / 65536.0f) - 1.0f;
            for (int c = 0; c < 3; c++) {
                float v = clampf(a[x * 3 + c] + n * g->grain, 0.0f, 255.0f);
                p[x * 3 + c] = (unsigned char)(int)(v + 0.5f);
            }
        }
    }
}

int bg_write(int fd, int preset, int w, int h) {
    bg_gen *g = bg_gen_new(preset, w, h);
    if (!g) return -1;
    int r = jpg_encode(fd, w, h, BG_QUALITY, bg_gen_rows, g);
    bg_gen_free(g);
    return r;
}
