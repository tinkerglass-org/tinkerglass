// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_PR_FIELD_H
#define TG_PR_FIELD_H
#include "rows.h"
#include "../view/picture.h"
#include <stddef.h>
#include <string.h>
#if defined(__aarch64__) && defined(__ARM_NEON)
#include <arm_neon.h>
#endif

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
#if defined(__aarch64__) && defined(__ARM_NEON)
    /* The centre sample rule below repeats every 16 output pixels. Shift
     * the last load back three samples to stay entirely inside its row. */
    _Static_assert(PR_WIDTH == 520 && FIELD_W == 640, "13 to 16 expansion");
    const uint8x16_t pick = { 0, 1, 2, 2, 3, 4, 5, 6, 6, 7, 8, 9, 10, 10, 11, 12 };
    const uint8x16_t tail = vaddq_u8(pick, vdupq_n_u8(3));
    for (unsigned y = 0; y < h; y++) {
        const uint8_t *luma = p + y*PR_WIDTH;
        for (unsigned x = 0; x < FIELD_W; x += 16) {
            const int last = x == FIELD_W - 16;
            uint8x16_t src = vld1q_u8(luma + x/16*13 - (last ? 3 : 0));
            vst1q_u8(f->y[y]+x, vqtbl1q_u8(src, last ? tail : pick));
        }
    }
    for (unsigned y = 0; y < h; y += 2) {
        const uint8_t *uv = p + (h+y/2)*PR_WIDTH;
        for (unsigned x = 0; x < FIELD_W/2; x += 16) {
            const int last = x == FIELD_W/2 - 16;
            uint8x16x2_t src = vld2q_u8(uv + x/16*26 - (last ? 6 : 0));
            for (unsigned c = 0; c < 2; c++) {
                uint8x16_t v = vqtbl1q_u8(src.val[c], last ? tail : pick);
                vst1q_u8(f->c[c][y]+x, v);
                vst1q_u8(f->c[c][y+1]+x, v);
            }
        }
    }
#else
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
#endif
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
