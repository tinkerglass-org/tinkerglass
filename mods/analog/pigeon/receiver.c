// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_RECEIVER_LAYOUT
#include "../gen/tg_analog_contract.h"
#endif
#if TG_RECEIVER_LAYOUT == 2
#include "transport.h"
#include <string.h>

/* Optional bench concealment for a small, bounded gap between valid pairs.
 * Never use a previous field, repair the edges or estimate sync. */
static void interpolate(uint8_t *dst, unsigned rows) {
    const uint8_t *before = dst - PR_WIDTH, *after = dst + rows*PR_WIDTH;
    for (unsigned j = 1; j <= rows; j++)
        for (unsigned x = 0; x < PR_WIDTH; x++)
            *dst++ = ((rows+1-j)*before[x] + j*after[x] + (rows+1)/2)/(rows+1);
}

/* A truncated record can consume the next magic, including the first row
 * of a good field. Retain its candidate suffix across USB fragments. Only a
 * full record with valid geometry and checksum can reach the picture path. */
static void resync(pr_receiver *r, unsigned n) {
    const uint8_t *p = r->record;
    ++r->discarded;
    r->next = r->used = 0;
    for (unsigned i = 1; i < n; ++i) {
        unsigned left = n - i;
        if (p[i] != 'P' || memcmp(p + i, "PRW1", left < 4 ? left : 4)) continue;
        if (left >= PR_HEADER && !pr_geometry(p + i)) continue;
        memmove(r->record, p + i, left);
        r->used = left;
        break;
    }
}

void pr_receive(pr_receiver *r, const uint8_t *in, unsigned n, pr_sink out, void *ctx) {
    while (n) {
        uint8_t *p = r->record;
        if (r->used < 4) {
            const uint8_t b = *in++; --n;
            if (b == "PRW1"[r->used]) p[r->used++] = b;
            else { r->used = b == 'P'; p[0] = 'P'; }
            continue;
        }
        const unsigned target = r->used < PR_HEADER ? PR_HEADER : PR_RECORD;
        unsigned m = target - r->used;
        if (m > n) m = n;
        memcpy(p + r->used, in, m);
        r->used += m; in += m; n -= m;
        if (r->used < target) continue;
        const uint32_t f = pr_u32(p+4);
        const unsigned y = pr_u16(p+8), h = pr_u16(p+10);
        if (target == PR_HEADER) {
            if (!pr_geometry(p)) resync(r, PR_HEADER);
            continue;
        }
        r->used = 0;
        if (pr_u16(p+14) != pr_check(p)) {
            resync(r, PR_RECORD);
            continue;
        }
        if (pr_idle(p)) {
            if (r->batches && f != r->last_batch + 1u) {
                ++r->holes;
                if (r->next) ++r->discarded;
                r->next = 0;
            }
            r->last_batch = f;
            r->samples = pr_u32(p+16);
            r->repeated = pr_u32(p+20);
            r->lines = pr_u32(p+24);
            r->on_time = pr_u32(p+28);
            r->vertical = pr_u32(p+32);
            r->pairs = pr_u32(p+36);
            r->locked = p[40];
            ++r->batches;
            continue;
        }
        if (!out) continue; /* startup probe only tracks checked batch markers */
        if (!y) {
            if (r->next) ++r->discarded;
            r->field = f; r->height = h; r->next = 0;
            r->missing = 0;
        }
        const unsigned gap = y >= r->next ? y - r->next : PR_MAX_H;
        if (r->field != f || r->height != h ||
            (gap && (!r->repair || !r->next || r->missing + gap > 6))) {
            if (r->next) ++r->discarded;
            r->next = 0;
            continue;
        }
        memcpy(r->nv12 + y*PR_WIDTH, p+PR_HEADER, 2*PR_WIDTH);
        memcpy(r->nv12 + (h+y/2)*PR_WIDTH, p+PR_HEADER+2*PR_WIDTH, PR_WIDTH);
        if (gap) {
            interpolate(r->nv12 + r->next*PR_WIDTH, gap);
            interpolate(r->nv12 + (h+r->next/2)*PR_WIDTH, gap/2);
            r->missing += gap;
        }
        r->next = y+2;
        if (r->next == h) {
            if (!out(ctx, r->nv12, h*PR_WIDTH*3/2)) {
                ++r->complete;
                if (r->missing) ++r->repaired;
                r->repaired_pairs += r->missing/2;
            }
            else ++r->discarded;
            r->next = 0;
        }
    }
}
#endif
