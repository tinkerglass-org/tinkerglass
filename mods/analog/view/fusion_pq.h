// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * fusion_pq.h — Raven-inspired Noise-Adaptive PQ, Auto NTSC Black Setup &
 *               Median-of-Medians Field Reference for Tinkerglass FM-CVBS
 *
 * Adapted from Raven rk_cvbs_demod.c (AGPL-3.0-or-later, Twotoz):
 *   1. Field Median-of-Medians Blank Reference (tg_med_ref_t):
 *      Eliminates vertical brightness ramping caused by line-by-line IIR tracking
 *      when FM clicks or noise bursts hit the back porch.
 *   2. Auto NTSC Black Setup (tg_ntsc_black_t):
 *      Histograms 32-px dark patches per NTSC field (1/64th percentile) to detect
 *      modern 0 IRE FPV cameras vs broadcast 7.5 IRE setup — prevents crushing
 *      shadow detail on Caddx / RunCam / Foxeer cameras.
 *   3. SNR-Adaptive Picture Quality (tg_pq_t):
 *      Measures flat sync-tip noise variance + FM click rate per field to compute
 *      live picture SNR (dB). On clean signals (>= 34 dB): ZERO filtering (100%
 *      razor-sharp comb detail). On degrading links (34 -> 18 dB): smoothly steps
 *      a 7-tap symmetric Gaussian horizontal luma LPF (reusing fm_cvbs_demod's
 *      NEON luma_fir kernel) and fades chroma under extreme noise (12 -> 5 dB).
 */
#ifndef TG_ANALOG_FUSION_PQ_H
#define TG_ANALOG_FUSION_PQ_H

#include <math.h>
#include <stdint.h>
#include <string.h>

#define TG_PQ_ONE        256
#define TG_PQ_STEPS      8
#define TG_PQ_MIN_LINES  16u
#define TG_PQ_SNR_HI     34.0f     /* dB: above this, 0% luma softening */
#define TG_PQ_SNR_LO     18.0f     /* dB: below this, full Gaussian luma smoothing */
#define TG_PQ_COL_HI     12.0f     /* dB: begin progressive chroma desaturation */
#define TG_PQ_COL_LO     5.0f      /* dB: clean high-contrast monochrome rescue */
#define TG_PQ_CLICK_W    0.0f      /* sync-tip noise drives luma LPF; repaired clicks do not soften sharp edges */
#define TG_NTSC_SETUP75  0.075f

enum {
    CVBS_PQ_OFF    = 0,
    CVBS_PQ_AUTO   = 1,
    CVBS_PQ_RESCUE = 2
};

enum {
    CVBS_SETUP_AUTO = 0,
    CVBS_SETUP_0    = 1,
    CVBS_SETUP_75   = 2
};

/* ---- 1. Field Interquartile Trimmed-Mean Blank Reference ----
 * Collects per-line back-porch blank levels across a field; at each field boundary
 * discards the lowest 25% and highest 25% (rejecting one-sided noise/burst outliers)
 * and averages the central 50% (cancelling symmetric +- clicks without snapping to
 * either rail like a bare median), holding one rock-solid reference per field. */
typedef struct {
    float    samples[288];
    float    held;
    float    boot_ema;
    unsigned count;
    int      ready;
    int      boot_n;
    uint32_t field;
} tg_med_ref_t;

static inline void tg_med_insert(float *vals, unsigned n, float x)
{
    while (n > 0u && vals[n - 1u] > x) {
        vals[n] = vals[n - 1u];
        n--;
    }
    vals[n] = x;
}

static inline void tg_med_reset(tg_med_ref_t *r)
{
    memset(r, 0, sizeof *r);
}

/* Feed one line's measured back-porch blank level; returns rock-solid field reference. */
static inline float tg_med_update(tg_med_ref_t *r, float blank_avg, float span, uint32_t field)
{
    if (field != r->field) {
        if (r->count >= 16u) {
            const unsigned q1 = r->count >> 2;
            const unsigned q3 = r->count - q1;
            float sum = 0.0f;
            for (unsigned i = q1; i < q3; i++) sum += r->samples[i];
            const float next = sum / (float)(q3 - q1);
            const float delta = next - r->held;
            const float limit = span * 0.08f;
            if (!r->ready || delta > limit || delta < -limit) r->held = next;
            else r->held += 0.25f * delta;
            r->ready = 1;
        }
        r->count = 0u;
        r->field = field;
    }
    if (r->count < 288u) {
        tg_med_insert(r->samples, r->count, blank_avg);
        r->count++;
    }
    if (!r->ready) {
        /* Smooth clipped bootstrap during the very first field */
        const float cap = span * 0.06f;
        if (r->boot_n < 16) {
            r->boot_n++;
            r->boot_ema += (blank_avg - r->boot_ema) / (float)r->boot_n;
        } else {
            float e = blank_avg - r->boot_ema;
            if (e > cap) e = cap;
            else if (e < -cap) e = -cap;
            r->boot_ema += 0.125f * e;
        }
        r->held = r->boot_ema;
    }
    return r->held;
}

/* ---- 2. Auto NTSC Black Setup (0 IRE vs 7.5 IRE) ---- */
typedef struct {
    uint16_t bins[64];
    unsigned patches;
    uint32_t field;
    float    black;            /* current active setup fraction [0.0 .. 0.075] */
    int      init;
} tg_ntsc_black_t;

static inline void tg_ntsc_black_reset(tg_ntsc_black_t *b)
{
    memset(b, 0, sizeof *b);
    b->black = TG_NTSC_SETUP75;
    b->init = 1;
}

/* Measure 32-sample dark patches on every 4th active NTSC line and update at field boundary. */
static inline float tg_ntsc_black_update(tg_ntsc_black_t *b, int mode,
                                         const int16_t *yb, int yn,
                                         int32_t blank_q13, float inv_span,
                                         int row, uint32_t field, int ref_ready)
{
    if (mode == CVBS_SETUP_0)  return 0.0f;
    if (mode == CVBS_SETUP_75) return TG_NTSC_SETUP75;
    if (!b->init) tg_ntsc_black_reset(b);

    if (field != b->field) {
        if (b->patches >= 192u) {
            unsigned idx = 0u, under = b->bins[0];
            while (under * 64u < b->patches && idx < 63u) under += b->bins[++idx];
            float at = ((float)idx - 0.5f) * (1.0f / 512.0f);
            if (at < 0.0f) at = 0.0f;
            if (at > TG_NTSC_SETUP75) at = TG_NTSC_SETUP75;
            const float step = at - b->black;
            /* Fast down-track (~0.25 s) for 0 IRE FPV cams; very slow up-track so bright scenes never lift black */
            b->black += step * (step < 0.0f ? (1.0f / 8.0f) : (1.0f / 4096.0f));
        }
        memset(b->bins, 0, sizeof b->bins);
        b->patches = 0u;
        b->field = field;
    }

    if (ref_ready && row >= 16 && row < 224 && !(row & 3) && yn >= 128) {
        const float k = inv_span * (512.0f / (32.0f * 8192.0f));
        const int x0 = 32, x1 = yn - 32;
        for (int x = x0; x + 32 <= x1; x += 32) {
            int32_t sum = -32 * blank_q13;
            for (int i = 0; i < 32; i++) sum += yb[x + i];
            int bin = (int)((float)sum * k + 0.5f);
            if (bin < 0) bin = 0;
            else if (bin > 63) bin = 63;
            b->bins[bin]++;
            b->patches++;
        }
    }
    return b->black;
}

/* ---- 3. SNR-Adaptive Picture Quality & 7-tap Gaussian Luma FIR Tables ---- */
typedef struct {
    float    acc;              /* sum of normalized sync-tip noise variances in current field */
    unsigned lines;
    unsigned clicks;           /* repaired clicks in current field */
    unsigned last_clicks;
    uint32_t field;
    int      seen;
    int      level;            /* 0..256 adaptive luma filter strength */
    int      colour;           /* 0..256 weak-signal colour desaturation */
    float    snr_db;           /* latest measured picture SNR in dB */
    int16_t  taps[TG_PQ_STEPS + 1][4]; /* Q15 taps in luma_fir() convention: c[0], 2*c[1..3] */
    int      tables_ready;
} tg_pq_t;

static inline void tg_pq_build_tables(tg_pq_t *pq)
{
    if (pq->tables_ready) return;
    /* Gaussian sigma 0.30 .. 1.10 samples -> -3 dB from ~5.4 MHz down to ~1.5 MHz at 15.36 MSPS.
     * Stored in luma_fir() convention: c[0] = centre (Q15), c[j] = 2 * side_j (Q15)
     * because luma_fir computes c[0]*x[m] + sum_j c[j] * ((x[m-j] + x[m+j]) / 2). */
    pq->taps[0][0] = 32767;
    pq->taps[0][1] = pq->taps[0][2] = pq->taps[0][3] = 0;
    for (int k = 1; k <= TG_PQ_STEPS; k++) {
        const float sg = 0.25f + 0.14f * (float)k;
        float w[4], sum = 0.0f;
        for (int t = 0; t < 4; t++) {
            w[t] = expf(-(float)(t * t) / (2.0f * sg * sg));
            sum += t ? 2.0f * w[t] : w[t];
        }
        int32_t sides = 0;
        for (int t = 1; t < 4; t++) {
            int32_t s2 = (int32_t)(2.0f * (w[t] / sum) * 32768.0f + 0.5f);
            if (s2 > 32767) s2 = 32767;
            pq->taps[k][t] = (int16_t)s2;
            sides += s2;
        }
        int32_t c0 = 32768 - sides;
        if (c0 > 32767) c0 = 32767;
        if (c0 < 0) c0 = 0;
        pq->taps[k][0] = (int16_t)c0;
    }
    pq->tables_ready = 1;
}

static inline void tg_pq_reset(tg_pq_t *pq)
{
    memset(pq, 0, sizeof *pq);
    pq->snr_db = 40.0f;
    tg_pq_build_tables(pq);
}

static inline int tg_pq_step(int level, float snr, float hi, float lo)
{
    if (hi <= lo + 0.1f) hi = lo + 0.1f;
    int target = (int)((hi - snr) * (float)TG_PQ_ONE / (hi - lo));
    if (target < 0) target = 0;
    if (target > TG_PQ_ONE) target = TG_PQ_ONE;
    if (target > level) return level + (target - level + 1) / 2;
    if (target < level - 8) {
        const int down = (level - target + 31) / 32;
        return level - (down > 2 ? down : 2);
    }
    return level;
}

/* Measure flat sync-tip variance on one line (normalized by video_span^2). */
static inline void tg_pq_measure_line(tg_pq_t *pq, const int16_t *lb, int s0, int s1,
                                      float sync_avg, float inv_video_span)
{
    const int n = s1 - s0;
    if (n < 6) return;
    const float mean_q13 = sync_avg * 8192.0f;
    float acc = 0.0f;
    for (int i = s0; i < s1; i++) {
        const float d = (float)lb[i] - mean_q13;
        acc += d * d;
    }
    const float var_rad2 = acc / ((float)n * 8192.0f * 8192.0f);
    pq->acc += var_rad2 * inv_video_span * inv_video_span;
    pq->lines++;
}

/* Commit field SNR estimate & step adaptive filter levels at field boundary. */
static inline void tg_pq_on_field(tg_pq_t *pq, uint32_t field, float *out_snr_db)
{
    if (pq->seen && field == pq->field) return;
    if (pq->seen && pq->lines >= TG_PQ_MIN_LINES) {
        const float n = (float)pq->lines;
        const float noise = pq->acc / n + TG_PQ_CLICK_W * (float)pq->clicks / n;
        float snr = noise > 1e-12f ? -10.0f * log10f(noise) : 60.0f;
        if (snr < 0.0f) snr = 0.0f;
        if (snr > 60.0f) snr = 60.0f;
        pq->snr_db = snr;
        pq->level = tg_pq_step(pq->level, snr, TG_PQ_SNR_HI, TG_PQ_SNR_LO);
        pq->colour = tg_pq_step(pq->colour, snr, TG_PQ_COL_HI, TG_PQ_COL_LO);
        pq->last_clicks = pq->clicks;
        if (out_snr_db) *out_snr_db = snr;
    }
    pq->acc = 0.0f;
    pq->lines = 0u;
    pq->clicks = 0u;
    pq->field = field;
    pq->seen = 1;
}

static inline int tg_pq_luma_step(const tg_pq_t *pq, int mode)
{
    if (mode == CVBS_PQ_OFF) return 0;
    const int lv = mode == CVBS_PQ_RESCUE ? TG_PQ_ONE : pq->level;
    return (lv * TG_PQ_STEPS + TG_PQ_ONE / 2) / TG_PQ_ONE;
}

static inline float tg_pq_chroma_scale(const tg_pq_t *pq, int mode)
{
    if (mode == CVBS_PQ_OFF) return 1.0f;
    if (mode == CVBS_PQ_RESCUE) return 0.0f;
    return (float)(TG_PQ_ONE - pq->colour) * (1.0f / 256.0f);
}

#endif /* TG_ANALOG_FUSION_PQ_H */
