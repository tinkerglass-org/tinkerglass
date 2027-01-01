// SPDX-License-Identifier: AGPL-3.0-or-later
/* Compare raw tiles one 3 ms period apart. Report the start of a
 * bracketed second copy only after eight quiet tiles. Constant signals
 * and persistent runs do not establish the limits of an overlap. */
#ifndef FM_OVERLAP_H
#define FM_OVERLAP_H
#include <stdint.h>
#include <stddef.h>
#include <string.h>

enum { OV_LAG = 46080, OV_TILE = 256, OV_QUIET = 8, OV_TILES = OV_LAG / OV_TILE };
_Static_assert(OV_LAG % OV_TILE == 0, "whole comparison tiles");
typedef struct {
    uint8_t history[OV_LAG];
    uint64_t seen, first, last, confirmed;
    unsigned cursor, matches, quiet;
    int bracketed;
} ov_state;

static inline unsigned ov_dist(uint8_t x, uint8_t y) {
    const uint8_t a = (uint8_t)(x - y), b = (uint8_t)(y - x);
    return a < b ? a : b;
}

/* Triangular quadrature approximation for circular phase correlation.
 * Compare centred covariance, so a shared DC offset cannot imply a repeat. */
static inline int ov_x(unsigned v) {
    const int p = (int)(v & 255) - 128;
    return (p < 0 ? -p : p) - 64;
}

static inline int ov_match(const uint8_t *a, const uint8_t *b) {
    if (!memcmp(a, b, OV_TILE)) return memcmp(a, a + 1, OV_TILE - 1) != 0;
    unsigned da = 0, db = 0;
    for (unsigned i = 1; i < OV_TILE; ++i) {
        da += ov_dist(a[i], a[i - 1]);
        db += ov_dist(b[i], b[i - 1]);
    }
    if (da < 16 * (OV_TILE - 1) || db < 16 * (OV_TILE - 1)) return 0;
    int ax = 0, ay = 0, bx = 0, by = 0, aa = 0, bb = 0, ab = 0;
    for (unsigned i = 0; i < OV_TILE; i++) {
        int x = ov_x(a[i]), y = ov_x(a[i] + 64), u = ov_x(b[i]), v = ov_x(b[i] + 64);
        ax += x;
        ay += y;
        bx += u;
        by += v;
        aa += x * x + y * y;
        bb += u * u + v * v;
        ab += x * u + y * v;
    }
    aa = aa * OV_TILE - ax * ax - ay * ay;
    bb = bb * OV_TILE - bx * bx - by * by;
    ab = ab * OV_TILE - ax * bx - ay * by;
    const int floor = OV_TILE * OV_TILE * 256;
    return aa > floor && bb > floor && ab > 0 && (int64_t)16 * ab * ab > (int64_t)aa * bb;
}

static inline void ov_tile(ov_state *s, const uint8_t *data, uint64_t *cut) {
    s->seen += OV_TILE;
    uint8_t *prev = s->history + s->cursor;
    if (s->seen - OV_TILE >= OV_LAG) {
        if (ov_match(prev, data)) {
            if (!s->matches) {
                s->first = s->seen - OV_TILE;
                s->bracketed = s->quiet == OV_QUIET;
            }
            s->last = s->seen;
            if (s->matches <= OV_TILES + 3) ++s->matches; /* saturate persistent runs */
            s->quiet = 0;
        } else if (s->quiet < OV_QUIET && ++s->quiet == OV_QUIET && s->matches) {
            const uint64_t length = s->last - s->first;
            if (s->bracketed && s->matches >= 3 * OV_TILES / 4 && length >= OV_LAG - 3 * OV_TILE &&
                length <= OV_LAG + 3 * OV_TILE) {
                /* Confirmed starts are separated by at least one lag plus
                 * five tiles. The count is bounded by seen/OV_LAG. */
                ++s->confirmed;
                *cut = s->first;
            }
            s->matches = 0;
        }
    }
    memcpy(prev, data, OV_TILE);
    s->cursor += OV_TILE;
    if (s->cursor == OV_LAG) s->cursor = 0;
}

#endif
