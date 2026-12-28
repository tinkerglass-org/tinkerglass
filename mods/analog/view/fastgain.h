// SPDX-License-Identifier: AGPL-3.0-or-later
/* The receive gain followed inside the radio (hook.c), frame by frame (0.26 ms, or 0.53 with fewer than four antennas). A change written
 * straight to the radio chips is in the samples within two of them (measured 2026-12-12) and costs no picture, so the gain
 * need not be spared as in gain.h: down as soon as samples come near full scale, up again when the signal has been low for
 * longer than a fade lasts. One gain for all four: combining them and choosing the best take their noise to be equal.
 * Pure: the radio's registers are hook.c's, and test/fastgain_test.c runs it on the host. */
#ifndef ANALOG_FASTGAIN_H
#define ANALOG_FASTGAIN_H
#include <stdint.h>

#define FG_STEP_DB   2          /* a step of the radio's gain table */
#define FG_STEPS     44u        /* and how many it has: 0 the highest gain */
/* Peaks on the 16-bit scale: 2032 is an 8-bit sample's +127. A signal far too strong is limited in the radio chip before the
 * converter, and then peaks anywhere from 1600 up (2026-12-12): both limits are below that. */
#define FG_TOP       1536u      /* 6 dB down at once */
#define FG_HIGH      1408u      /* for FG_HIGH_N samples: a step down */
#define FG_LOW       896u       /* below: room for a step up (2 dB) and 1.9 dB for the level's own ripple. With 0.2 dB of it the gain
                                 * went to and fro 16 times a second on a still signal of one antenna (2026-12-12) */
#define FG_VERY_LOW  224u       /* two steps at a time */
#define FG_DEEP_LOW  112u       /* three steps at a time on severe drops (>24 dB below target) */
#define FG_HIGH_N    30000u     /* samples: 2 ms */
#define FG_WAIT_N    250000u    /* 16 ms under FG_LOW before the first step up: a fade of a moving quad is shorter */
#define FG_UP_N      30000u     /* then one every 2 ms */
#define FG_HARD      4          /* one component in so many at FG_TOP, of all antennas looked at: 12 dB down at once */
#define FG_BUCKETS   8u         /* rolling peak memory: 8 x 2 ms = 16 ms */
#define FG_BUCKET_N  30720u     /* ~2 ms per bucket at 15.36 MS/s */
#define FG_HEAT_WIN  614400u    /* ~40 ms: attack shortly after a rise marks that gain step hot */
#define FG_HEAT_DEC  4608000u   /* ~300 ms per unit of heat decay */
#define FG_HEAT_MAX  3u
#define FG_HEAT_GAP  224u       /* extra headroom required to step back into a hot gain step */
#define FG_HEAT_HOLD 1120u      /* ~2 dB below FG_HIGH: hold heat while peaks would re-trigger FG_HIGH */

typedef struct {
    int32_t  d;                 /* steps down from the gain the window was opened with */
    int32_t  min, max;          /* its limits */
    uint32_t high, low;         /* samples in a row */
    uint32_t pos, bucket;       /* monotonic sample counter & active peak-memory bucket */
    uint32_t since_up;          /* samples since last gain increase */
    uint32_t heat_dec;          /* samples toward next heat decay */
    int32_t  hot_d;             /* recently overloaded step */
    uint8_t  heat, pvalid;
    uint16_t peaks[FG_BUCKETS]; /* recent peak per time bucket */
} fastgain_t;

static inline void fastgain_init(fastgain_t *g, int32_t min, int32_t max)
{
    g->d = 0; g->min = min; g->max = max; g->high = 0u; g->low = 0u;
    g->pos = 0u; g->bucket = 0u; g->since_up = FG_HEAT_WIN; g->heat_dec = 0u;
    g->hot_d = min - 1; g->heat = 0u; g->pvalid = 0u;
    for (uint32_t i = 0u; i < FG_BUCKETS; i++) g->peaks[i] = 0u;
}

static inline void fastgain_rebase_peaks(fastgain_t *g, int32_t by)
{
    /* Each 2 dB step scales linear amplitude by 10^(-0.1) ~= 203/256 (down) or 322/256 (up). */
    const int32_t steps = by < 0 ? -by : by;
    for (uint32_t i = 0u; i < FG_BUCKETS; i++) {
        uint32_t v = g->peaks[i];
        if (!v) continue;
        for (int32_t s = 0; s < steps; s++) {
            v = by > 0 ? (v * 203u + 128u) >> 8 : (v * 322u + 128u) >> 8;
            if (v > 2048u) { v = 2048u; break; }
            if (v < 1u) { v = 1u; break; }
        }
        g->peaks[i] = (uint16_t)v;
    }
}

/* The peak to go by when only the best antennas are received: one that clips (antenna.h, over) is not chosen, so without
 * this the gain would stay where a weak one needs it, and the strong one shut out for good */
static inline uint32_t fastgain_peak(uint32_t peak, int over)
{
    return over && peak < FG_HIGH ? FG_HIGH : peak;
}

/* A frame of n samples wholly at the present gain: its peak, and of `looked` components `full` at FG_TOP or more. Returns the steps to
 * change by (positive: less gain), already in g->d */
static inline int32_t fastgain_frame(fastgain_t *g, uint32_t n, uint32_t peak, uint32_t full, uint32_t looked)
{
    /* Update rolling time-indexed peak memory */
    g->pos += n;
    const uint32_t b = g->pos / FG_BUCKET_N;
    if (!g->pvalid) {
        g->bucket = b;
        g->pvalid = 1u;
    } else if (b != g->bucket) {
        const uint32_t adv = b - g->bucket;
        if (adv >= FG_BUCKETS) {
            for (uint32_t i = 0u; i < FG_BUCKETS; i++) g->peaks[i] = 0u;
        } else {
            for (uint32_t s = 1u; s <= adv; s++) g->peaks[(g->bucket + s) % FG_BUCKETS] = 0u;
        }
        g->bucket = b;
    }
    const uint32_t bi = b % FG_BUCKETS;
    const uint16_t pk16 = (uint16_t)(peak > 2048u ? 2048u : peak);
    if (pk16 > g->peaks[bi]) g->peaks[bi] = pk16;
    uint32_t recent = pk16;
    for (uint32_t i = 0u; i < FG_BUCKETS; i++) if (g->peaks[i] > recent) recent = g->peaks[i];

    /* Advance anti-hunting heat timers (hold heat while peaks would re-trigger FG_HIGH at +2 dB) */
    g->since_up = n >= FG_HEAT_WIN - g->since_up ? FG_HEAT_WIN : g->since_up + n;
    if (peak >= FG_HEAT_HOLD) {
        g->heat_dec = 0u;
    } else if (g->heat > 0u) {
        g->heat_dec += n;
        if (g->heat_dec >= FG_HEAT_DEC) {
            g->heat--;
            g->heat_dec = 0u;
        }
    }

    int32_t by = 0;
    g->high = peak >= FG_HIGH ? g->high + n : 0u;
    g->low = peak < FG_LOW ? g->low + n : 0u;
    if (peak >= FG_TOP) by = full * FG_HARD > looked ? 6 : 3;
    else if (g->high >= FG_HIGH_N) by = 1;
    else if (g->low >= FG_WAIT_N + FG_UP_N) {
        const int vlow = peak < FG_VERY_LOW;
        const int deep = peak < FG_DEEP_LOW;
        const uint32_t ref_peak = vlow ? peak : recent;
        const int hot_next = g->heat > 0u && (g->d - 1) <= g->hot_d;
        const uint32_t need_low = hot_next ? (FG_LOW - FG_HEAT_GAP) : FG_LOW;
        const uint32_t need_wait = hot_next && !vlow ? (FG_WAIT_N << g->heat) + FG_UP_N : FG_WAIT_N + FG_UP_N;
        if (ref_peak < need_low && g->low >= need_wait) {
            by = deep ? -3 : (vlow ? -2 : -1);
            g->low = FG_WAIT_N;
        }
    }
    if (by > 0) {
        g->high = 0u;
        if (g->since_up < FG_HEAT_WIN) {
            g->hot_d = g->d;
            if (g->heat < FG_HEAT_MAX) g->heat++;
            g->heat_dec = 0u;
        }
    } else if (by < 0) {
        g->since_up = 0u;
    }
    if (g->d + by > g->max) by = g->max - g->d;
    if (g->d + by < g->min) by = g->min - g->d;
    if (by != 0) {
        g->d += by;
        fastgain_rebase_peaks(g, by);
    }
    return by;
}
#endif
