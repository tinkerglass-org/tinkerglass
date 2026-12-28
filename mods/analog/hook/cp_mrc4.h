// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * cp_mrc4.h: integer-only 4-antenna maximal-ratio combining, 8-bit I/Q in and out.
 *
 * Shared between the Sparrow2 CP Cortex-M7 hook (hook/cp_hook.c, -nostdlib -mfloat-abi=soft)
 * and the host unit test (test/cp_mrc4_test.c). The goggles filter the result and take its phase
 * (view/iqlp.c): the channel filter only helps before the phase, and 7 taps do not fit in here.
 */
#ifndef TG_ANALOG_CP_MRC4_H
#define TG_ANALOG_CP_MRC4_H

#ifndef IQP_NO_STDINT
#include <stdint.h>
#endif
#include "../view/iq_pack.h"

#ifndef CP_W_BLOCK
/* samples with weights of their own, as a frame of the goggles' combining (mrc4.c): with one set for 4 frames moving
 * antennas lost 2 to 6 dB against it (simulated) */
#define CP_W_BLOCK 4096u
#endif
#define CP_W_STEP  64u                  /* the weights come from every 64th sample */
#define CP_W_SUM 252                    /* sum of |W| at most */

typedef struct {
    int32_t p[4], cr[4], ci[4];         /* smoothed power & legacy scratch */
    uint32_t noise[4];                  /* smoothed M2M4 noise floor per antenna */
    int32_t ref;
    int32_t have;
    int8_t  W[8];                       /* cached MRC weights */
    int32_t b[2];                       /* cached DC bias */
} cp_mrc4_t;

static inline void cp_mrc4_reset(cp_mrc4_t *m)
{
    for (int i = 0; i < 4; i++) { m->p[i] = 0; m->cr[i] = 0; m->ci[i] = 0; m->noise[i] = 0u; }
    m->ref = 0; m->have = 0;
    for (int i = 0; i < 8; i++) m->W[i] = 0;
    m->b[0] = m->b[1] = 0;
}

#if defined(__ARM_FEATURE_DSP) && __ARM_FEATURE_DSP
static inline __attribute__((always_inline)) uint32_t cp_shadd8(uint32_t a, uint32_t b)
{ uint32_t r; __asm__("shadd8 %0, %1, %2" : "=r"(r) : "r"(a), "r"(b)); return r; }
static inline __attribute__((always_inline)) uint32_t cp_sxtb16(uint32_t x)
{ uint32_t r; __asm__("sxtb16 %0, %1" : "=r"(r) : "r"(x)); return r; }
static inline __attribute__((always_inline)) uint32_t cp_sxtb16_r8(uint32_t x)
{ uint32_t r; __asm__("sxtb16 %0, %1, ror #8" : "=r"(r) : "r"(x)); return r; }
static inline __attribute__((always_inline)) int32_t cp_smlad(uint32_t a, uint32_t b, int32_t acc)
{ int32_t r; __asm__("smlad %0, %1, %2, %3" : "=r"(r) : "r"(a), "r"(b), "r"(acc)); return r; }
static inline __attribute__((always_inline)) void cp_pld(const void *p)
{ __asm__ volatile("pld [%0, #256]" :: "r"(p)); }
#else
static inline uint32_t cp_shadd8(uint32_t a, uint32_t b)
{
    uint32_t r = 0u;
    for (uint32_t j = 0; j < 4u; j++) {
        const int32_t x = (int8_t)(a >> (8u * j));
        const int32_t y = (int8_t)(b >> (8u * j));
        r |= ((uint32_t)((x + y) >> 1) & 0xffu) << (8u * j);
    }
    return r;
}
static inline void cp_pld(const void *p) { (void)p; }
static inline uint8_t cp_byte(int32_t y) { y >>= 8; return (uint8_t)(y > 127 ? 127 : y < -128 ? -128 : y); }
#endif

#ifdef __clang__
#define CP_MINSIZE __attribute__((noinline, minsize))
#else
#define CP_MINSIZE
#endif

static inline uint32_t cp_isqrt(uint32_t v)
{
    if (!v) return 0u;
    uint32_t x = 1u << ((33u - (uint32_t)__builtin_clz(v)) >> 1);
    for (;;) {
        const uint32_t nx = (x + v / x) >> 1;
        if (nx >= x) return x;
        x = nx;
    }
}

static inline void cp_fit4(int32_t re[4], int32_t im[4], uint32_t bits)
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

/* Computes 8-bit MRC weights W[8] (sum |W| <= CP_W_SUM) and DC bias b[2] using M2M4
 * per-antenna noise estimation, 4x4 Hermitian covariance power iteration, and phase-continuous
 * inter-block alignment (informed by Raven quad.c, 32-bit integer only). */
static CP_MINSIZE void cp_mrc4_weights(cp_mrc4_t *m, const uint32_t *src, uint32_t n, uint32_t stride,
                                       uint32_t dc, int8_t W[8], int32_t b[2])
{
    enum { MAX_PROBES = 64 };
    int8_t pi[MAX_PROBES][4], pq[MAX_PROBES][4];
    uint32_t raw_p[4] = { 0u, 0u, 0u, 0u };
    uint32_t sum_e[4] = { 0u, 0u, 0u, 0u };
    uint32_t sum_e2[4] = { 0u, 0u, 0u, 0u };
    uint32_t np = 0u;
    uint32_t step = n / MAX_PROBES;
    if (step < CP_W_STEP) step = CP_W_STEP;
    if (step == 0u) step = 1u;

    for (uint32_t k = 0; k < n && np < MAX_PROBES; k += step, np++) {
        const uint32_t *x = src + k * stride;
        uint32_t w0 = x[0], w1 = x[1];
        if (stride == 4u) { w0 = cp_shadd8(w0, x[2]); w1 = cp_shadd8(w1, x[3]); }
        const int32_t I[4] = { (int8_t)w0, (int8_t)(w0 >> 16), (int8_t)w1, (int8_t)(w1 >> 16) };
        const int32_t Q[4] = { (int8_t)(w0 >> 8), (int8_t)(w0 >> 24), (int8_t)(w1 >> 8), (int8_t)(w1 >> 24) };
        for (int a = 0; a < 4; a++) {
            pi[np][a] = (int8_t)I[a];
            pq[np][a] = (int8_t)Q[a];
            const uint32_t e = (uint32_t)(I[a] * I[a] + Q[a] * Q[a]);
            raw_p[a] += e;
            const uint32_t ev = e >> 4;
            sum_e[a] += ev;
            sum_e2[a] += ev * ev;
        }
    }
    if (np == 0u) np = 1u;

    /* Maintain m->p[] smoothed antenna power for HUD bars */
    for (int a = 0; a < 4; a++) {
        const int32_t p = (int32_t)raw_p[a];
        m->p[a] = m->have ? m->p[a] + ((p - m->p[a]) >> 2) : p;
    }

    /* M2M4 per-antenna signal vs noise estimation */
    uint32_t sig[4], recip[4], gain[4];
    int ref = 0;
    uint32_t best_q = 0u;
    for (int a = 0; a < 4; a++) {
        const uint32_t m2 = sum_e[a] / np;
        const uint32_t m4 = sum_e2[a] / np;
        const uint32_t disc = 2u * m2 * m2;
        uint32_t tone = disc > m4 ? cp_isqrt(disc - m4) : 0u;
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

    /* 4x4 Hermitian covariance matrix: cov[b][a] = sum conj(x_b) * x_a >> 8; diagonal = signal only */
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
        /* All antennas noise-like: fall back to raw correlation with strongest */
        for (int a = 0; a < 4; a++) {
            wr[a] = a == ref ? (int32_t)(raw_p[a] >> 8) : cov_r[ref][a];
            wi[a] = a == ref ? 0 : -cov_i[ref][a];
        }
    } else {
        /* 2 rounds of inverse-noise-weighted power iteration on the 4x4 covariance */
        for (int a = 0; a < 4; a++) {
            wr[a] = cov_r[a][ref];
            wi[a] = cov_i[a][ref];
        }
        cp_fit4(wr, wi, 14u);
        for (int a = 0; a < 4; a++) { wr[a] *= (int32_t)gain[a]; wi[a] *= (int32_t)gain[a]; }
        cp_fit4(wr, wi, 11u);

        for (int round = 0; round < 2; round++) {
            int32_t nr[4], ni[4];
            for (int a = 0; a < 4; a++) {
                int32_t tr = 0, ti = 0;
                for (int c = 0; c < 4; c++) {
                    /* conj(cov[c][a]) * w[c] -> cov[a][c] * w[c] */
                    tr += cov_r[c][a] * wr[c] + cov_i[c][a] * wi[c];
                    ti += cov_r[c][a] * wi[c] - cov_i[c][a] * wr[c];
                }
                nr[a] = tr >> 8;
                ni[a] = ti >> 8;
            }
            cp_fit4(nr, ni, 14u);
            for (int a = 0; a < 4; a++) {
                wr[a] = nr[a] * (int32_t)gain[a];
                wi[a] = ni[a] * (int32_t)gain[a];
            }
            cp_fit4(wr, wi, 11u);
        }
    }

    /* Phase-continuous inter-block alignment: rotate onto previous W (or positive ref on first block) */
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
        /* Scale weights into int8 with sum(|W|) <= CP_W_SUM and max(|W|) <= 127 (32-bit integer only) */
        uint32_t usum = (uint32_t)sum, utop = (uint32_t)top, norm_sh = 0u;
        while (usum > 65535u) { usum >>= 1; utop >>= 1; norm_sh++; }
        if (usum == 0u) usum = 1u;
        if (utop == 0u) utop = 1u;
        const uint32_t s_sum = ((uint32_t)CP_W_SUM << 16) / usum;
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
            int32_t s = 0, big = 0, bigv = 0;
            for (int j = 0; j < 8; j++) {
                const int32_t av = W[j] < 0 ? -W[j] : W[j];
                s += av;
                if (av > bigv) { bigv = av; big = j; }
            }
            if (s <= CP_W_SUM) break;
            W[big] = (int8_t)(W[big] > 0 ? W[big] - 1 : W[big] + 1);
        }
    }

    int32_t br = 0, bi = 0;
    for (int a = 0; a < 4; a++) {
        br += (int32_t)W[2 * a] - (int32_t)W[2 * a + 1];
        bi += (int32_t)W[2 * a] + (int32_t)W[2 * a + 1];
    }
    b[0] = (br * (int32_t)dc) >> 2;
    b[1] = (bi * (int32_t)dc) >> 2;
}

#if defined(__ARM_FEATURE_DSP) && __ARM_FEATURE_DSP
/* Zero-spill Thumb-2 Cortex-M7 DSP inner loop. 30.1 cycles/sample at 20 MHz (stride 4) with the weights, the peak scan and the handshake, measured. */
typedef struct {
    uint32_t w[4];      /* wr01, wi01, wr23, wi23 */
    int32_t  b[2];      /* DC bias and rounding b0, b1 */
} cp_mrc4_ctx_t;

#define CP_MRC4_DOT                                                                         \
    "ldrd    r12, r14, [sp, #0]\n\t"            /* yi = b0, yq = b1 */                      \
    "sxtb16  r10, r8\n\t"                       /* i01 (fills ldrd shadow) */               \
    "sxtb16  r11, r8,  ror #8\n\t"              /* q01 */                                   \
    "smlad   r12, r10, r4, r12\n\t"             /* yi += i01.wr01 */                        \
    "smlad   r14, r11, r4, r14\n\t"             /* yq += q01.wr01 */                        \
    "smlad   r14, r10, r5, r14\n\t"             /* yq += i01.wi01 */                        \
    "smuad   r10, r11, r5\n\t"                  /* tmp = q01.wi01 */                        \
    "sxtb16  r8,  r9\n\t"                       /* i23 (fills smuad shadow) */              \
    "sxtb16  r11, r9,  ror #8\n\t"              /* q23 (fills smuad shadow) */              \
    "sub     r12, r12, r10\n\t"                 /* yi -= tmp */                             \
    "smlad   r12, r8,  r6, r12\n\t"             /* yi += i23.wr23 */                        \
    "smlad   r14, r11, r6, r14\n\t"             /* yq += q23.wr23 */                        \
    "smlad   r14, r8,  r7, r14\n\t"             /* yq += i23.wi23 */                        \
    "smuad   r10, r11, r7\n\t"                  /* tmp2 = q23.wi23 */

/* The sum's bits 8 up, clipped to a byte each (the weights carry `up`).
 * ssat r14 fills the smuad r10 latency slot, removing the dead nop. */
#define CP_MRC4_SAMPLE                                                                      \
    CP_MRC4_DOT                                                                             \
    "ssat    r14, #8, r14, asr #8\n\t"          /* fills smuad r10 shadow */                \
    "sub     r12, r12, r10\n\t"                 /* yi -= tmp2 */                            \
    "ssat    r12, #8, r12, asr #8\n\t"                                                      \
    "bfi     r12, r14, #8, #8\n\t"                                                          \
    "strh    r12, [r1], #2\n\t"

__attribute__((noinline, naked))
static void cp_mrc4_asm(const uint32_t *src, uint8_t *dst, uint8_t *end, const cp_mrc4_ctx_t *ctx,
                        uint32_t stride4)
{
    __asm__ volatile(
        "push    {r4-r11, lr}\n\t"
        "ldr     r14, [sp, #36]\n\t"            /* stride4 */
        "ldmia   r3, {r4, r5, r6, r7, r8, r9}\n\t" /* wr01, wi01, wr23, wi23, b0, b1 */
        "push    {r8, r9}\n\t"                  /* [sp, #0] = b0, [sp, #4] = b1 */
        "cmp     r1,  r2\n\t"
        "bhs     9f\n\t"
        "cmp     r14, #0\n\t"
        "beq     2f\n\t"
        /* stride == 4 (20 MHz: 2x unrolled = 1 cache line / iter) */
        "1:\n\t"
        "pld     [r0, #1024]\n\t"
        "ldmia   r0!, {r8, r9, r10, r11}\n\t"
        "shadd8  r8,  r8,  r10\n\t"
        "shadd8  r9,  r9,  r11\n\t"
        CP_MRC4_SAMPLE
        "cmp     r1,  r2\n\t"
        "bhs     9f\n\t"
        "ldmia   r0!, {r8, r9, r10, r11}\n\t"
        "shadd8  r8,  r8,  r10\n\t"
        "shadd8  r9,  r9,  r11\n\t"
        CP_MRC4_SAMPLE
        "cmp     r1,  r2\n\t"
        "blo     1b\n\t"
        "b       9f\n\t"
        /* stride == 2 (10 MHz: 2x unrolled) */
        "2:\n\t"
        "pld     [r0, #512]\n\t"
        "ldmia   r0!, {r8, r9}\n\t"
        CP_MRC4_SAMPLE
        "cmp     r1,  r2\n\t"
        "bhs     9f\n\t"
        "ldmia   r0!, {r8, r9}\n\t"
        CP_MRC4_SAMPLE
        "cmp     r1,  r2\n\t"
        "blo     2b\n\t"
        "9:\n\t"
        "add     sp,  sp,  #8\n\t"
        "pop     {r4-r11, pc}\n\t"
    );
}
#endif

/* n samples with one set of weights, 2n bytes of [I Q]. Zero-spill Cortex-M7 Thumb-2 DSP SIMD when available. */
static inline void cp_mrc4_block(const cp_mrc4_t *m, const uint32_t *src, uint32_t n, uint32_t stride, uint32_t up, uint8_t *dst)
{
    const int8_t *const W = m->W;
    const int32_t g = 1 << up, b0 = m->b[0] * g + 128, b1 = m->b[1] * g + 128;
#if defined(__ARM_FEATURE_DSP) && __ARM_FEATURE_DSP
#define CP_PAIR(a, b) ((uint32_t)(uint16_t)(W[a] * g) | ((uint32_t)(uint16_t)(W[b] * g) << 16))
    const cp_mrc4_ctx_t ctx = { .w = { CP_PAIR(0, 2), CP_PAIR(1, 3), CP_PAIR(4, 6), CP_PAIR(5, 7) }, .b = { b0, b1 } };
    cp_mrc4_asm(src, dst, dst + 2u * n, &ctx, stride == 4u ? 1u : 0u);
#else
    const int32_t w0r = W[0], w0i = W[1], w1r = W[2], w1i = W[3];
    const int32_t w2r = W[4], w2i = W[5], w3r = W[6], w3i = W[7];
    for (uint32_t k = 0; k < n; k++) {
        const uint32_t *x = src + k * stride;
        uint32_t u0 = x[0], u1 = x[1];
        if (stride == 4u) {
            u0 = cp_shadd8(u0, x[2]);
            u1 = cp_shadd8(u1, x[3]);
        }
        const int32_t x0i = (int8_t)u0,       x0q = (int8_t)(u0 >> 8);
        const int32_t x1i = (int8_t)(u0 >> 16), x1q = (int8_t)(u0 >> 24);
        const int32_t x2i = (int8_t)u1,       x2q = (int8_t)(u1 >> 8);
        const int32_t x3i = (int8_t)(u1 >> 16), x3q = (int8_t)(u1 >> 24);

        const int32_t yi = b0 + g * (w0r * x0i - w0i * x0q + w1r * x1i - w1i * x1q
                              + w2r * x2i - w2i * x2q + w3r * x3i - w3i * x3q);
        const int32_t yq = b1 + g * (w0r * x0q + w0i * x0i + w1r * x1q + w1i * x1i
                              + w2r * x2q + w2i * x2i + w3r * x3q + w3i * x3i);

        dst[2u * k] = cp_byte(yi);
        dst[2u * k + 1u] = cp_byte(yq);
    }
#endif
}

/* Combines n samples of 4-antenna 8-bit I/Q from `src` (stride 2 or 4 words) into 2n bytes of [I Q] at `dst`: every
 * CP_W_BLOCK samples with weights of their own. Returns the samples' peak, scanned in a separate sparse pass. */
static inline uint32_t cp_mrc4_run(cp_mrc4_t *m, const uint32_t *src, uint32_t n, uint32_t stride,
                                   uint32_t dc, uint32_t up, uint32_t fg_top4,
                                   uint8_t *dst,
                                   uint32_t *out_full, uint32_t *out_looked)
{
    /* Sparse fastgain peak scan (every 32nd sample, as the AP does for IQ8X4, kept out of the hot sample loop) */
    uint32_t pk = 0u, full = 0u, looked = 0u;
    for (uint32_t k = 0; k < n; k += 32u) {
        const uint32_t *x = src + k * stride;
        const uint32_t u0 = x[0], u1 = x[1];
        for (uint32_t j = 0; j < 4u; j++) {
            const int32_t vx = (int8_t)(u0 >> (8u * j));
            const int32_t vy = (int8_t)(u1 >> (8u * j));
            const uint32_t ax = (uint32_t)(vx < 0 ? -vx : vx);
            const uint32_t ay = (uint32_t)(vy < 0 ? -vy : vy);
            if (ax > pk) pk = ax;
            if (ay > pk) pk = ay;
            full += (ax >= fg_top4) + (ay >= fg_top4);
        }
        looked += 8u;
    }

    for (uint32_t at = 0u; at < n; at += CP_W_BLOCK) {
        const uint32_t len = n - at < CP_W_BLOCK ? n - at : CP_W_BLOCK;
        cp_mrc4_weights(m, src + at * stride, len, stride, dc, m->W, m->b);
        cp_mrc4_block(m, src + at * stride, len, stride, up, dst + 2u * at);
    }

    if (out_full) *out_full = full;
    if (out_looked) *out_looked = looked;
    return pk << 4;
}

#endif /* TG_ANALOG_CP_MRC4_H */
