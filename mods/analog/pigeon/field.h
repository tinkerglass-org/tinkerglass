// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_PR_FIELD_H
#define TG_PR_FIELD_H
#include "rows.h"
#include "../view/picture.h"
#include <stddef.h>
#include <string.h>

/* No parity or RF strength is carried in PRW1. Expand one NV12 field to
 * the existing scaler's 640-wide planar 4:2:2 input, with neutral metadata. */
static inline void pr_expand(field_t *f, const uint8_t *p, unsigned h, uint64_t t) {
    memset(f, 0, offsetof(field_t, y));
    f->t_us = t;
    f->h = h;
    if (!p) {
        memset(f->y, 16, sizeof f->y);
        memset(f->c, 128, sizeof f->c);
        return;
    }
    for (unsigned y = 0; y < h; ++y) {
        const uint8_t *luma = p + y*PR_WIDTH, *uv = p + (h+y/2)*PR_WIDTH;
        for (unsigned x = 0; x < FIELD_W; ++x)
            f->y[y][x] = luma[(2*x+1)*PR_WIDTH/(2*FIELD_W)];
        for (unsigned x = 0; x < FIELD_W/2; ++x) {
            unsigned i = 2*((2*x+1)*PR_WIDTH/(2*FIELD_W));
            f->c[0][y][x] = uv[i];
            f->c[1][y][x] = uv[i+1];
        }
    }
}
typedef struct {
    uint64_t last;
    uint32_t id;
    unsigned height, streak;
} pr_video;

static inline int pr_fresh(const pr_video *v, uint64_t now) {
    return v->streak && now >= v->last && now - v->last < 100000;
}
static inline int pr_track(pr_video *v, unsigned h, uint32_t id, uint64_t now) {
    if (v->id == id && v->height == h) return 0;
    /* At 4 MB/s a complete PAL field can arrive 77 ms after the last. */
    if (v->height != h || v->id + 1u != id || !pr_fresh(v, now))
        v->streak = 0;
    v->id = id;
    v->last = now;
    v->height = h;
    if (v->streak < 3) ++v->streak;
    return 1;
}
#endif
