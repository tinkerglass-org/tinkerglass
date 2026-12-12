// SPDX-License-Identifier: AGPL-3.0-or-later
#include "osd.h"
#include <math.h>
#include <string.h>

#define X0      24
#define Y0      1032            /* small, in the foot's left corner of the 1080 row picture */
#define BAR_W   7
#define BAR_GAP 5
#define BAR_H   30              /* 10 steps of 3 rows */
#define STEPS   10
#define DBM_MIN (-95)           /* no step */
#define DBM_MAX (-35)           /* all of them */
#define NOISE_0 17              /* %: view.c's NOISE_ONLY, from which on there is no video */

int g_osd_on;
static uint32_t g_word;         /* atomic: 4 x 5 bits of steps, 7 of quality */

static int step_of(float dbm) {
    const int s = (int)lrintf((dbm - DBM_MIN) * STEPS / (DBM_MAX - DBM_MIN));
    return s < 0 ? 0 : s > STEPS ? STEPS : s;
}

void osd_set(const float *power, int ant, int dbm, int noise_pct, int video) {
    uint32_t w = 0;
    float max = 0;
    if (power) for (int a = 0; a < 4; a++) if (power[a] > max) max = power[a];
    for (int a = 0; a < 4; a++) {
        int s = 0;
        if (max > 0) s = power[a] > 0 ? step_of(dbm + 10 * log10f(power[a] / max)) : 0;
        else if (a == ant) s = step_of((float)dbm);
        w |= (uint32_t)s << (5 * a);
    }
    int q = video ? 100 - noise_pct * 100 / NOISE_0 : 0;
    q = q < 0 ? 0 : q > 100 ? 100 : q;
    __atomic_store_n(&g_word, w | (uint32_t)q << 20, __ATOMIC_RELAXED);
}

/* 3 x 5 dots, a row of three bits each from the top */
static const struct { char c; uint8_t r[5]; } FONT[] = {
    { '0', { 7, 5, 5, 5, 7 } }, { '1', { 2, 6, 2, 2, 7 } }, { '2', { 7, 1, 7, 4, 7 } }, { '3', { 7, 1, 7, 1, 7 } },
    { '4', { 5, 5, 7, 1, 1 } }, { '5', { 7, 4, 7, 1, 7 } }, { '6', { 7, 4, 7, 5, 7 } }, { '7', { 7, 1, 1, 1, 1 } },
    { '8', { 7, 5, 7, 5, 7 } }, { '9', { 7, 5, 7, 1, 7 } }, { '-', { 0, 0, 7, 0, 0 } }, { 'Q', { 2, 5, 5, 6, 3 } },
};

typedef struct { uint8_t *y, *uv; int stride, row0, row1; } to_t;

/* A rectangle of one grey, the part of it in the rows */
static void rect(const to_t *t, int x, int y, int w, int h, uint8_t luma) {
    const int a = y > t->row0 ? y : t->row0, b = y + h < t->row1 ? y + h : t->row1;
    for (int r = a; r < b; r++) {
        memset(t->y + (size_t)r * t->stride + x, luma, (size_t)w);
        if (!(r & 1)) memset(t->uv + (size_t)(r / 2) * t->stride + (x & ~1), 128, (size_t)((w + (x & 1) + 1) & ~1));
    }
}

static void text(const to_t *t, int x, int y, int dot, const char *s) {
    for (; *s; s++, x += 4 * dot)
        for (unsigned i = 0; i < sizeof FONT / sizeof FONT[0]; i++) {
            if (FONT[i].c != *s) continue;
            for (int pass = 0; pass < 2; pass++)            /* a black shadow, then white */
                for (int r = 0; r < 5; r++)
                    for (int c = 0; c < 3; c++)
                        if (FONT[i].r[r] >> (2 - c) & 1)
                            rect(t, x + c * dot + (pass ? 0 : 2), y + r * dot + (pass ? 0 : 2), dot, dot, pass ? 235 : 16);
        }
}

static char *number(char *o, int v) {
    if (v < 0) { *o++ = '-'; v = -v; }
    if (v >= 100) *o++ = (char)('0' + v / 100);
    if (v >= 10) *o++ = (char)('0' + v / 10 % 10);
    *o++ = (char)('0' + v % 10);
    *o = 0;
    return o;
}

void osd_draw(uint8_t *y, uint8_t *uv, int stride, int row0, int row1) {
    if (!__atomic_load_n(&g_osd_on, __ATOMIC_RELAXED) || row1 <= Y0) return;
    const uint32_t w = __atomic_load_n(&g_word, __ATOMIC_RELAXED);
    const to_t t = { y, uv, stride, row0, row1 };
    for (int a = 0; a < 4; a++) {
        const int x = X0 + a * (BAR_W + BAR_GAP), h = (int)(w >> (5 * a) & 31) * (BAR_H / STEPS);
        rect(&t, x - 1, Y0 - 1, BAR_W + 2, BAR_H + 2, 16);          /* a thin dark edge: seen on any picture */
        rect(&t, x, Y0 + BAR_H - h, BAR_W, h, 235);
    }
    char q[8] = "Q";
    number(q + 1, (int)(w >> 20 & 127));
    text(&t, X0 + 4 * (BAR_W + BAR_GAP) + 8, Y0, 6, q);
}
