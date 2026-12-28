// SPDX-License-Identifier: AGPL-3.0-or-later
#include "mrc4.h"
#include "iq_pack.h"
#include <stdlib.h>
#include <math.h>
#include <string.h>

#define SUM_K   0.25f           /* sums by a quarter a frame: fades at flight speed are slower */
#define REF_UP  2.0f            /* another antenna becomes the reference with this much more power: each change turns
                                   the output's phase once */

void mrc4_reset(mrc4_t *m) { memset(m, 0, sizeof *m); }

static inline uint8_t phase_of(int32_t yi, int32_t yq, const uint8_t *lut)
{
    const int32_t sg = yq < 0 ? -1 : 0;           /* as the table's fold: ~I, ~Q for Q < 0 */
    const int32_t fi = yi ^ sg, fq = yq ^ sg;
    uint32_t big = (uint32_t)(fi < 0 ? -fi : fi) | (uint32_t)fq;
    uint32_t sh = 0;
    if (big > 63u) sh = 32u - (uint32_t)__builtin_clz(big) - 6u;   /* the table takes |I|, |Q| < 64: the phase kept */
    if (yi > 32767) yi = 32767;
    if (yi < -32768) yi = -32768;
    if (yq > 32767) yq = 32767;
    if (yq < -32768) yq = -32768;
    return (uint8_t)iqp_phase_byte(((uint32_t)yi & 0xffffu) | ((uint32_t)yq << 16), sh, lut);
}

/* The combined sample y = sum of W_a x_a with 8-bit weights (sum of |W| at most 255, so y fits 16 bits with no
 * saturation), then its phase byte from the table. On the goggles 16-bit weights and a 32-bit sum took 18 ns a sample
 * (2026-12-10); 8-bit weights lose a few hundredths of a dB (mrc4_test) and the MACs take 8 samples an instruction. */
static inline uint8_t phase16(int32_t yi, int32_t yq, const uint8_t *lut) { return phase_of(yi, yq, lut); }
#if defined(__aarch64__)
#include <arm_neon.h>
static void combine(const int8_t *s, int n, const int8_t W[8], const int16_t b[2], const uint8_t *lut, uint8_t *ph)
{
    int k = 0;
    int8x8_t wr[4], wi[4];
    for (int a = 0; a < 4; a++) { wr[a] = vdup_n_s8(W[2 * a]); wi[a] = vdup_n_s8(W[2 * a + 1]); }
    for (; k + 8 <= n; k += 8) {
        const int16x8x4_t v = vld4q_s16((const int16_t *)(const void *)(s + 8 * k));
        int16x8_t yi = vdupq_n_s16(b[0]), yq = vdupq_n_s16(b[1]);
        for (int a = 0; a < 4; a++) {
            const int8x8_t I = vmovn_s16(v.val[a]), Q = vshrn_n_s16(v.val[a], 8);
            yi = vmlal_s8(yi, I, wr[a]); yi = vmlsl_s8(yi, Q, wi[a]);
            yq = vmlal_s8(yq, Q, wr[a]); yq = vmlal_s8(yq, I, wi[a]);
        }
        /* the table's index as iqp_phase_byte forms it, with the shift that brings |I|, |Q| under 64 */
        const int16x8_t sg = vshrq_n_s16(yq, 15);
        const int16x8_t fi = veorq_s16(yi, sg), fq = veorq_s16(yq, sg);
        const uint16x8_t big = vorrq_u16(vreinterpretq_u16_s16(vabsq_s16(fi)), vreinterpretq_u16_s16(fq));
        const int16x8_t sh = vnegq_s16(vmaxq_s16(vsubq_s16(vdupq_n_s16(10), vreinterpretq_s16_u16(vclzq_u16(big))), vdupq_n_s16(0)));
        const uint16x8_t ri = vreinterpretq_u16_s16(vshlq_s16(fi, sh)), rq = vreinterpretq_u16_s16(vshlq_s16(fq, sh));
        const uint16x8_t idx = vorrq_u16(vshlq_n_u16(vandq_u16(ri, vdupq_n_u16(127)), 6), vandq_u16(rq, vdupq_n_u16(63)));
        const uint8x8_t neg = vmovn_u16(vandq_u16(vreinterpretq_u16_s16(sg), vdupq_n_u16(128)));
        /* lane by lane into general registers: a store and reloads of it stalled the core */
        uint8x8_t out = vdup_n_u8(0);
        out = vset_lane_u8(lut[vgetq_lane_u16(idx, 0)], out, 0); out = vset_lane_u8(lut[vgetq_lane_u16(idx, 1)], out, 1);
        out = vset_lane_u8(lut[vgetq_lane_u16(idx, 2)], out, 2); out = vset_lane_u8(lut[vgetq_lane_u16(idx, 3)], out, 3);
        out = vset_lane_u8(lut[vgetq_lane_u16(idx, 4)], out, 4); out = vset_lane_u8(lut[vgetq_lane_u16(idx, 5)], out, 5);
        out = vset_lane_u8(lut[vgetq_lane_u16(idx, 6)], out, 6); out = vset_lane_u8(lut[vgetq_lane_u16(idx, 7)], out, 7);
        vst1_u8(ph + k, veor_u8(out, neg));
    }
    for (; k < n; k++) {
        const int8_t *x = s + 8 * k;
        int32_t yi = b[0], yq = b[1];
        for (int a = 0; a < 4; a++) { yi += W[2 * a] * x[2 * a] - W[2 * a + 1] * x[2 * a + 1]; yq += W[2 * a] * x[2 * a + 1] + W[2 * a + 1] * x[2 * a]; }
        ph[k] = phase16(yi, yq, lut);
    }
}
#else
static void combine(const int8_t *s, int n, const int8_t W[8], const int16_t b[2], const uint8_t *lut, uint8_t *ph)
{
    for (int k = 0; k < n; k++) {
        const int8_t *x = s + 8 * k;
        int32_t yi = b[0], yq = b[1];
        for (int a = 0; a < 4; a++) { yi += W[2 * a] * x[2 * a] - W[2 * a + 1] * x[2 * a + 1]; yq += W[2 * a] * x[2 * a + 1] + W[2 * a + 1] * x[2 * a]; }
        ph[k] = phase16(yi, yq, lut);
    }
}
#endif

static inline uint32_t mrc4_isqrt(uint32_t v)
{
    if (!v) return 0u;
    uint32_t x = 1u << ((33u - (uint32_t)__builtin_clz(v)) >> 1);
    for (;;) {
        const uint32_t nx = (x + v / x) >> 1;
        if (nx >= x) return x;
        x = nx;
    }
}

static inline void mrc4_fit4(int32_t re[4], int32_t im[4], uint32_t bits)
{
    uint32_t mag = 0u;
    for (int a = 0; a < 4; a++) {
        mag |= (uint32_t)(re[a] < 0 ? -re[a] : re[a]) | (uint32_t)(im[a] < 0 ? -im[a] : im[a]);
    }
    const uint32_t floor_bit = 1u << (bits - 1u);
    const uint32_t sh = 32u - bits - (uint32_t)__builtin_clz(mag | floor_bit);
    for (int a = 0; a < 4; a++) {
        re[a] >>= sh;
        im[a] >>= sh;
    }
}

/* Unified M2M4 + 4x4 Hermitian covariance + phase-continuous inter-block MRC weights
 * (deterministic integer-only algorithm matching cp_mrc4.h, bit-exact across x86_64 and AArch64). */
static void weights(mrc4_t *m, const int8_t *s, int n, int8_t W[8], int16_t b[2])
{
    enum { MAX_PROBES = 64 };
    int8_t pi[MAX_PROBES][4], pq[MAX_PROBES][4];
    uint32_t raw_p[4] = { 0u, 0u, 0u, 0u };
    uint32_t sum_e[4] = { 0u, 0u, 0u, 0u };
    uint32_t sum_e2[4] = { 0u, 0u, 0u, 0u };
    uint32_t np = 0u;
    int step = n / MAX_PROBES;
    if (step < 16) step = 16;

    for (int k = 0; k < n && np < MAX_PROBES; k += step, np++) {
        const int8_t *x = s + 8 * k;
        for (int a = 0; a < 4; a++) {
            const int32_t I = x[2 * a], Q = x[2 * a + 1];
            pi[np][a] = (int8_t)I;
            pq[np][a] = (int8_t)Q;
            const uint32_t e = (uint32_t)(I * I + Q * Q);
            raw_p[a] += e;
            const uint32_t ev = e >> 4;
            sum_e[a] += ev;
            sum_e2[a] += ev * ev;
        }
    }
    if (np == 0u) np = 1u;

    /* Maintain m->p[] smoothed antenna power for HUD bars (scaled as ~256 probes) */
    for (int a = 0; a < 4; a++) {
        const float p = (float)raw_p[a] * (256.0f / (float)np);
        m->p[a] = m->have ? m->p[a] + SUM_K * (p - m->p[a]) : p;
    }

    /* M2M4 per-antenna signal vs noise estimation */
    uint32_t sig[4], recip[4], gain[4];
    int ref = 0;
    uint32_t best_q = 0u;
    for (int a = 0; a < 4; a++) {
        const uint32_t m2 = sum_e[a] / np;
        const uint32_t m4 = sum_e2[a] / np;
        const uint32_t disc = 2u * m2 * m2;
        uint32_t tone = disc > m4 ? mrc4_isqrt(disc - m4) : 0u;
        if (tone > m2) tone = m2;
        const uint32_t fresh_n = m2 - tone;
        uint32_t mean_n = fresh_n;
        if (m->have && m->noise[a] > 0u) {
            uint32_t old = m->noise[a];
            if (old > m2) old = m2;
            mean_n = old - (old >> 2) + (fresh_n >> 2);
        }
        m->noise[a] = mean_n ? mean_n : (m2 ? 1u : 0u);
        sig[a] = m2 > mean_n ? m2 - mean_n : 0u;
        const uint32_t nfloor = (m2 - sig[a]) + (m2 >> 5) + 1u;
        recip[a] = 32768u / nfloor;
        const uint32_t rel = sig[a] * recip[a];
        gain[a] = rel < 8192u ? (recip[a] * rel) >> 13 : recip[a];
        if (rel > best_q) { best_q = rel; ref = a; }
    }
    if (!best_q) {
        for (int a = 1; a < 4; a++) if (raw_p[a] > raw_p[ref]) ref = a;
    }
    m->ref = ref;

    /* 4x4 Hermitian covariance matrix; diagonal holds signal power only */
    int32_t cov_r[4][4], cov_i[4][4];
    for (int a = 0; a < 4; a++) {
        cov_r[a][a] = (int32_t)((sig[a] * np) >> 4);
        cov_i[a][a] = 0;
        for (int c = a + 1; c < 4; c++) {
            int32_t sr = 0, si = 0;
            for (uint32_t k = 0; k < np; k++) {
                const int32_t ai = pi[k][a], aq = pq[k][a];
                const int32_t ci = pi[k][c], cq = pq[k][c];
                sr += ci * ai + cq * aq;
                si += ci * aq - cq * ai;
            }
            sr >>= 8; si >>= 8;
            cov_r[c][a] = sr; cov_i[c][a] = si;
            cov_r[a][c] = sr; cov_i[a][c] = -si;
        }
    }

    int32_t wr[4], wi[4];
    if (best_q == 0u) {
        for (int a = 0; a < 4; a++) {
            wr[a] = a == ref ? (int32_t)(raw_p[a] >> 8) : cov_r[ref][a];
            wi[a] = a == ref ? 0 : -cov_i[ref][a];
        }
    } else {
        for (int a = 0; a < 4; a++) { wr[a] = cov_r[a][ref]; wi[a] = cov_i[a][ref]; }
        mrc4_fit4(wr, wi, 14u);
        for (int a = 0; a < 4; a++) { wr[a] *= (int32_t)gain[a]; wi[a] *= (int32_t)gain[a]; }
        mrc4_fit4(wr, wi, 11u);

        for (int round = 0; round < 2; round++) {
            int32_t nr[4], ni[4];
            for (int a = 0; a < 4; a++) {
                int32_t tr = 0, ti = 0;
                for (int c = 0; c < 4; c++) {
                    tr += cov_r[c][a] * wr[c] + cov_i[c][a] * wi[c];
                    ti += cov_r[c][a] * wi[c] - cov_i[c][a] * wr[c];
                }
                nr[a] = tr >> 8;
                ni[a] = ti >> 8;
            }
            mrc4_fit4(nr, ni, 14u);
            for (int a = 0; a < 4; a++) { wr[a] = nr[a] * (int32_t)gain[a]; wi[a] = ni[a] * (int32_t)gain[a]; }
            mrc4_fit4(wr, wi, 11u);
        }
    }

    /* Phase-continuous inter-block alignment: rotate onto previous frame's W */
    if (m->have) {
        int32_t ar = 0, ai = 0;
        for (int a = 0; a < 4; a++) {
            const int32_t pr = m->W[2 * a], pqi = m->W[2 * a + 1];
            ar += wr[a] * pr + wi[a] * pqi;
            ai += wr[a] * pqi - wi[a] * pr;
        }
        const uint32_t ap = (uint32_t)(ar < 0 ? -ar : ar) | (uint32_t)(ai < 0 ? -ai : ai);
        if (ap > 0u) {
            const uint32_t ash = 22u - (uint32_t)__builtin_clz(ap | 1024u);
            ar >>= ash;
            ai >>= ash;
            for (int a = 0; a < 4; a++) {
                const int32_t r0 = wr[a], i0 = wi[a];
                wr[a] = (r0 * ar - i0 * ai) >> 10;
                wi[a] = (r0 * ai + i0 * ar) >> 10;
            }
        }
    } else if (wr[ref] < 0) {
        for (int a = 0; a < 4; a++) { wr[a] = -wr[a]; wi[a] = -wi[a]; }
    }
    m->have = 1;

    int32_t sum = 0, top = 0;
    for (int a = 0; a < 4; a++) {
        const int32_t ar = wr[a] < 0 ? -wr[a] : wr[a];
        const int32_t ai = wi[a] < 0 ? -wi[a] : wi[a];
        sum += ar + ai;
        if (ar > top) top = ar;
        if (ai > top) top = ai;
    }

    if (sum <= 0 || top <= 0) {
        for (int j = 0; j < 8; j++) W[j] = 0;
        W[2 * m->ref] = 127;
    } else {
        uint32_t usum = (uint32_t)sum, utop = (uint32_t)top, norm_sh = 0u;
        while (usum > 65535u) { usum >>= 1; utop >>= 1; norm_sh++; }
        if (usum == 0u) usum = 1u;
        if (utop == 0u) utop = 1u;
        const uint32_t s_sum = (254u << 16) / usum;
        const uint32_t s_top = (127u << 16) / utop;
        const uint32_t g = s_sum < s_top ? s_sum : s_top;
        for (int a = 0; a < 4; a++) {
            const int32_t nr = wr[a] >> norm_sh;
            const int32_t ni = wi[a] >> norm_sh;
            int32_t vr = (nr * (int32_t)g + (nr >= 0 ? 32768 : -32768)) >> 16;
            int32_t vi = (ni * (int32_t)g + (ni >= 0 ? 32768 : -32768)) >> 16;
            if (vr > 127) vr = 127;
            if (vr < -127) vr = -127;
            if (vi > 127) vi = 127;
            if (vi < -127) vi = -127;
            W[2 * a] = (int8_t)vr;
            W[2 * a + 1] = (int8_t)vi;
        }
        for (;;) {
            int32_t ssum = 0, big = 0, bigv = 0;
            for (int j = 0; j < 8; j++) {
                const int32_t av = W[j] < 0 ? -W[j] : W[j];
                ssum += av;
                if (av > bigv) { bigv = av; big = j; }
            }
            if (ssum <= 254) break;
            W[big] = (int8_t)(W[big] > 0 ? W[big] - 1 : W[big] + 1);
        }
    }
    memcpy(m->W, W, 8);

    /* the bias undone where it is free: y starts at sum of W (dc/4 + j dc/4); |y| stays within 16 bits */
    int32_t sr = 0, si = 0;
    for (int a = 0; a < 4; a++) { sr += W[2 * a] - W[2 * a + 1]; si += W[2 * a] + W[2 * a + 1]; }
    b[0] = (int16_t)((sr * m->dc + (sr >= 0 ? 2 : -2)) / 4);
    b[1] = (int16_t)((si * m->dc + (si >= 0 ? 2 : -2)) / 4);
}

void mrc4_phase(mrc4_t *m, const int8_t *s, int n, const uint8_t *lut, uint8_t *ph)
{
    if (n <= 0) return;
    int8_t W[8]; int16_t b[2];
    weights(m, s, n, W, b);
    combine(s, n, W, b, lut, ph);
}

void mrc4_iq(mrc4_t *m, const int8_t *s, int n, int16_t *yi, int16_t *yq)
{
    if (n <= 0) return;
    int8_t W[8]; int16_t b[2];
    weights(m, s, n, W, b);
    int k = 0;
#if defined(__aarch64__)
    int8x8_t wr[4], wi[4];
    for (int a = 0; a < 4; a++) { wr[a] = vdup_n_s8(W[2 * a]); wi[a] = vdup_n_s8(W[2 * a + 1]); }
    for (; k + 8 <= n; k += 8) {
        const int16x8x4_t v = vld4q_s16((const int16_t *)(const void *)(s + 8 * k));
        int16x8_t i = vdupq_n_s16(b[0]), q = vdupq_n_s16(b[1]);
        for (int a = 0; a < 4; a++) {
            const int8x8_t I = vmovn_s16(v.val[a]), Q = vshrn_n_s16(v.val[a], 8);
            i = vmlal_s8(i, I, wr[a]); i = vmlsl_s8(i, Q, wi[a]);
            q = vmlal_s8(q, Q, wr[a]); q = vmlal_s8(q, I, wi[a]);
        }
        vst1q_s16(yi + k, i); vst1q_s16(yq + k, q);
    }
#endif
    for (; k < n; k++) {
        const int8_t *x = s + 8 * k;
        int32_t i = b[0], q = b[1];
        for (int a = 0; a < 4; a++) { i += W[2 * a] * x[2 * a] - W[2 * a + 1] * x[2 * a + 1]; q += W[2 * a] * x[2 * a + 1] + W[2 * a + 1] * x[2 * a]; }
        yi[k] = (int16_t)i; yq[k] = (int16_t)q;
    }
}
