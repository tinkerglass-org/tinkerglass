// SPDX-License-Identifier: AGPL-3.0-or-later
#include "../pigeon/rows.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static pr_encoder e;
static pr_receiver r;
static unsigned packets, drop, mode, seq, best, run;
static int hue = 1;
static int impulses;
static int expected; /* -1 = unlabelled recording, 0 = negative control */

static int field(void *ctx, const uint8_t *p, unsigned n) {
    (void)ctx;
    run = seq+1 == r.field ? run+1 : 1;
    seq = r.field;
    if (run > best) best = run;
    if (expected < 0) return 0;
    assert(expected && n == (unsigned)expected*PR_WIDTH*3/2);
    assert(r.height == (unsigned)expected);
    if (impulses) {
        /* A single line can contain a click. Check whole patches of the
         * grey and white bars and both chroma signs on every field. */
        int g = 0, w = 0, cb = 0, cr = 0;
        for (int y = 40; y < 100; y++) for (int x = 120; x < 160; x++) {
            g += p[2*y*PR_WIDTH+x];
            w += p[2*y*PR_WIDTH+x+300];
            cb += p[(expected+y)*PR_WIDTH+2*x];
            cr += p[(expected+y)*PR_WIDTH+2*x+1];
        }
        assert(w-g > 60*2400 && g > 60*2400 && cb < 118*2400 && cr > 138*2400);
        return 0;
    }
    /* Inspect actual pixels, so a free-running decoder cannot pass. */
    const uint8_t *y = p+80*PR_WIDTH, *uv = p+(expected+40)*PR_WIDTH;
    int grey = 0, white = 0, u = 0, v = 0;
    for (int x = 120; x < 160; x++) {
        grey += y[x]; white += y[x+300];
        u += uv[2*x]; v += uv[2*x+1];
    }
    assert(white-grey > 40*60 && grey > 40*60);
    /* NV12 Cb then Cr. Counted fields alone cannot catch swapped chroma or
     * a decoder that adds colour to grey while a reference burst is present. */
    u -= 128*40;
    v -= 128*40;
    if (!hue) assert(abs(u) < 40*3 && abs(v) < 40*3);
    else assert(hue*u < -40*10 && hue*v > 40*10);
    return 0;
}

static int pair(void *ctx, const uint8_t *p, unsigned n) {
    (void)ctx;
    assert(n == PR_RECORD);
    unsigned k = packets++;
    if (mode == 4) return -1;
    if (k == drop && mode == 1) return 0;
    if (mode == 6 && k >= drop && k < drop+3) return 0;
    if (mode == 7 && k >= drop && k < drop+4) return 0;
    uint8_t b[PR_RECORD];
    memcpy(b, p, n);
    if (k == drop && mode == 2) b[91] ^= 8;
    if (k == drop && mode == 3) n -= 13;
    /* Uneven fragments split the magic, header and pixel payload. */
    for (unsigned pos = 0; pos < n;) {
        unsigned m = 1+(pos*31+k)%347;
        if (m > n-pos) m = n-pos;
        pr_receive(&r, b+pos, m, field, NULL);
        pos += m;
    }
    return 0;
}

int main(int argc, char **argv) {
    if (argc != 4 && argc != 5) return 2;
    if (argc == 5) {
        if (!strcmp(argv[4], "grey")) hue = 0;
        else if (!strcmp(argv[4], "opposite")) hue = -1;
        else if (!strcmp(argv[4], "impulses")) impulses = 1;
        else return 2;
    }
    expected = atoi(argv[1]);
    mode = (unsigned)atoi(argv[2]);
    r.repair = mode >= 6;
    drop = 170;
    pr_init(&e, atoi(argv[3]), pair, NULL);
    int8_t buf[23040];
    unsigned j = 0, gap = 0;
    size_t n;
    while ((n = fread(buf, 1, 1 + ((++j*8791u) % sizeof buf), stdin))) {
        if (mode == 5 && !gap && packets >= drop) {
            pr_gap(&e, (unsigned)n);
            assert(!e.demod.ph_pend_n && e.demod.ph_prev == e.phase);
            gap = 1;
            continue;
        }
        if (pr_feed(&e, buf, (unsigned)n)) {
            assert(mode == 4 && packets == 1 && e.failed);
            while (fread(buf, 1, sizeof buf, stdin)) {} /* drain the test pipe */
            return 0;
        }
    }
    assert(!ferror(stdin) && !pr_flush(&e) && mode != 4);
    unsigned rejected = r.discarded;
    if (expected > 0) {
        assert(best >= (impulses ? 3u : 5u));
        if (mode == 6) assert(!rejected && r.repaired == 1 && r.repaired_pairs == 3);
        else assert(mode ? rejected >= 1 : rejected == 0);
    } else if (!expected) assert(!r.complete);
    printf("pairs=%u fields=%u best=%u discarded=%u stale=%u bytes=%u repaired=%u pairs_filled=%u\n",
        packets, r.complete, best, rejected, e.stale, packets*PR_RECORD, r.repaired, r.repaired_pairs);
    return 0;
}
