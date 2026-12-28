// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * smart_color.h — Unified 2nd-order Burst Flywheel + SmartColor ACC Controller
 *
 * Combines Raven's coherent SmartColor confidence/asymmetric ACC controller and
 * 2nd-order alpha-beta burst flywheel (adapted from Raven rk_smart_color.h &
 * rk_cvbs_demod.c by Twotoz, AGPL-3.0-or-later) with Tinkerglass's free-running
 * subcarrier LO frame and 2-line comb luma / delay-line chroma decoder.
 *
 * Key gains over raw line-by-line burst measurement + binary colour killer:
 *   1. Noisy or click-hit bursts are rejected; the line demodulates cleanly from
 *      the flywheel's predicted phase (eliminating wrong-hue scanlines).
 *   2. Asymmetric ACC (fast attack 0.25, slow release 0.0625) prevents noise bursts
 *      from over-driving chroma gain while smoothly regulating weak VTX bursts.
 *   3. Continuous saturation fade (sat_q8 = conf / 192) replaces harsh binary
 *      grey/colour flickering on weak links.
 *   4. Retains locked ACC & confidence across vertical blanking and short USB gaps
 *      (<= 40 lines), preventing grey strips at the top of fields.
 *   5. 10 MHz single-sideband burst compensation (partial sqrt ACC curve for narrow
 *      NTSC/PAL reception so 10 MHz doesn't over-saturate mid-grey chroma).
 */
#ifndef TG_ANALOG_SMART_COLOR_H
#define TG_ANALOG_SMART_COLOR_H

#include <math.h>
#include <stdint.h>
#include <string.h>

#define TG_SC_ONE       256u
#define TG_SC_FULL_CONF 192u
#define TG_SC_MAX_GAIN  4.0f
#define TG_SC_HOLD      60u        /* line evidence budget while locked */
#define TG_SC_MIN_REL   0.20f      /* minimum plausible burst amplitude (fraction of nominal) */
#define TG_SC_COH_MIN   0.78f      /* minimum coherence against flywheel prediction */
#define TG_SC_ALPHA     0.25f      /* burst flywheel phase gain per usable line */
#define TG_SC_BETA      0.03125f   /* burst flywheel frequency (turn/line) gain */
#define TG_SC_TURN_MAX  0.12f      /* clamp rad/line turn against runaway on noise */
#define TG_SC_GAP_MAX   40u        /* max vertical-blank / drop gap that preserves ACC */

enum {
    TG_SC_WIDE        = 0,
    TG_SC_NARROW_NTSC = 1,
    TG_SC_NARROW_PAL  = 2
};

typedef struct {
    unsigned confidence;
    unsigned locked;
    unsigned sat_q8;
    float    amplitude;        /* smoothed relative burst amplitude (1.0 = nominal) */
    float    gain;             /* ACC gain relative to nominal */
    int      std_id;           /* 1 = NTSC, 2 = PAL */
    /* 2nd-order burst flywheel in free-running LO frame (PAL uses 2 alternating classes) */
    float    mc[2], ms[2];
    float    turn;             /* rad per line drift in the free-running LO frame */
    uint32_t mline[2];
    uint8_t  mvalid[2];
    uint32_t last_line;
    int      have_last;
} tg_smart_color_t;

static inline void tg_sc_reset(tg_smart_color_t *c)
{
    memset(c, 0, sizeof *c);
}

/* 10 MHz reception can attenuate one FM sideband of the burst (which sits at blanking)
 * while active mid-grey chroma keeps both sidebands. Apply partial dB compensation
 * between 0.5x and 1.0x nominal on narrow bandwidth (adapted from Raven rk_smart_color_gain). */
static inline float tg_sc_gain(float amplitude, int narrow)
{
    if (!(amplitude > 1e-6f)) return 0.0f;
    float gain = 1.0f / amplitude;
    if (narrow != TG_SC_WIDE && amplitude < 1.0f) {
        const float clamped = amplitude > 0.5f ? amplitude : 0.5f;
        const float root = sqrtf(clamped);
        gain *= (narrow == TG_SC_NARROW_PAL) ? sqrtf(root) : root;
    }
    return gain > TG_SC_MAX_GAIN ? TG_SC_MAX_GAIN : gain;
}

static inline int tg_sc_update_reg(tg_smart_color_t *c, int usable,
                                   float rel_amp2, int narrow, unsigned hold)
{
    if (hold == 0u) hold = 1u;
    if (!usable || !(rel_amp2 > 0.0f)) {
        const unsigned decay = c->locked ? (2u * TG_SC_ONE + hold - 1u) / hold : 64u;
        c->confidence = c->confidence > decay ? c->confidence - decay : 0u;
        if (!c->confidence) {
            c->locked = 0u;
            c->sat_q8 = 0u;
            c->amplitude = 0.0f;
            c->gain = 0.0f;
            return 0;
        }
    } else {
        const unsigned add = c->locked ? 16u : 32u;
        c->confidence = c->confidence + add > TG_SC_ONE ? TG_SC_ONE : c->confidence + add;
        float ratio = rel_amp2;
        if (ratio > 6.0f) ratio = 6.0f;
        const float amp = sqrtf(ratio);
        if (!(c->amplitude > 0.0f)) {
            c->amplitude = amp;
        } else {
            /* Asymmetric ACC: suppress sudden excess quickly (0.25), raise gain slowly (0.0625) */
            const float alpha = amp > c->amplitude ? 0.25f : 0.0625f;
            c->amplitude += alpha * (amp - c->amplitude);
        }
        if (c->confidence >= TG_SC_ONE) c->locked = 1u;
    }

    if (!c->locked || !(c->amplitude > 0.0f)) {
        c->sat_q8 = 0u;
        c->gain = 0.0f;
        return 0;
    }
    c->sat_q8 = c->confidence >= TG_SC_FULL_CONF ? TG_SC_ONE
              : c->confidence * TG_SC_ONE / TG_SC_FULL_CONF;
    c->gain = tg_sc_gain(c->amplitude, narrow);
    return 1;
}

/* Feed one line's measured burst phasor A = (ar, ai) in the free-running LO frame,
 * normalised by video_span (so rel_amp2 = |A|^2 / (video_span * nom)^2).
 *
 * Outputs:
 *   *out_mr, *out_mi: flywheel burst phasor in LO frame (for NTSC: burst vector;
 *                     for PAL: averaged -U axis vector across the two classes).
 *   *out_acc_gain:    effective ACC * smooth saturation factor (1.0 for nominal burst).
 * Returns 1 if chroma should be enabled on this line, 0 if colour-killed. */
static inline int tg_sc_step(tg_smart_color_t *c, float ar, float ai,
                             float amp2, float nom_span, uint32_t line_ctr,
                             int is_pal, int narrow_bw, int force_seed,
                             float *out_mr, float *out_mi, float *out_acc_gain,
                             int *out_usable)
{
    if (out_usable) *out_usable = 0;
    const int std_id = is_pal ? 2 : 1;
    if (c->std_id != std_id) {
        tg_sc_reset(c);
        c->std_id = std_id;
    }

    const uint32_t dline = c->have_last ? (line_ctr - c->last_line) : 0u;
    const int follows = c->have_last && dline >= 1u && dline <= 2u;
    const int short_gap = c->have_last && !follows && dline > 2u && dline <= TG_SC_GAP_MAX;

    if (c->have_last && !follows && !short_gap) {
        /* Long dropout or fresh stream: reset completely.
         * Across normal vertical blanking (<= 40 lines), fm_cvbs_demod's free-running LO
         * and line_ctr stay continuous for both NTSC and PAL, so keep both classes' predictors! */
        tg_sc_reset(c);
        c->std_id = std_id;
    }
    c->last_line = line_ctr;
    c->have_last = 1;

    const int cls = is_pal ? (int)(line_ctr & 1u) : 0;

    /* Predict this line's burst phasor from the 2nd-order flywheel */
    float pr = 0.0f, pi = 0.0f;
    uint32_t k = 0u;
    if (c->mvalid[cls]) {
        const uint32_t dk = line_ctr - c->mline[cls];
        if (dk >= 1u && dk <= TG_SC_HOLD + 8u) {
            k = dk;
            const float ang = c->turn * (float)k;
            const float tc = cosf(ang), ts = sinf(ang);
            pr = c->mc[cls] * tc - c->ms[cls] * ts;
            pi = c->mc[cls] * ts + c->ms[cls] * tc;
        }
    }

    const float nom2 = nom_span * nom_span;
    const float rel_amp2 = nom2 > 1e-18f ? amp2 / nom2 : 0.0f;
    const int plausible = rel_amp2 > (TG_SC_MIN_REL * TG_SC_MIN_REL) && rel_amp2 < 6.0f;

    int usable = 0;
    if (plausible) {
        if (k > 0u) {
            const float sr = ar + pr, si = ai + pi;
            const float p2 = pr * pr + pi * pi;
            const float coh = (sr * sr + si * si) / (2.0f * (amp2 + p2) + 1e-20f);
            usable = coh >= TG_SC_COH_MIN;
        } else {
            /* First line of class: seed phase predictor, require follow-up to lock
             * unless caller explicitly pre-seeded (e.g. single-line unit tests). */
            usable = force_seed ? 1 : 0;
            c->mc[cls] = ar;
            c->ms[cls] = ai;
            c->mline[cls] = line_ctr;
            c->mvalid[cls] = 1u;
        }
    }

    /* Single-line unit tests (e.g. burst_gain_test) set burst_vote = BURST_VOTE_MAX
     * before calling decode_scanline() once; honour immediate lock on a plausible burst. */
    if (force_seed && usable && !c->locked) {
        c->confidence = TG_SC_ONE;
        c->locked = 1u;
        c->amplitude = sqrtf(rel_amp2 > 6.0f ? 6.0f : rel_amp2);
    }

    /* On vertical blanking return, validate against predictor then re-anchor turn */
    if (short_gap && usable) {
        k = 0u;
        c->turn = 0.0f;
    }

    const int narrow = !narrow_bw ? TG_SC_WIDE : (is_pal ? TG_SC_NARROW_PAL : TG_SC_NARROW_NTSC);
    const int was_locked = (int)c->locked;
    const int locked = tg_sc_update_reg(c, usable, rel_amp2, narrow, TG_SC_HOLD);

    if (!was_locked && !usable) {
        c->turn = 0.0f;
        if (plausible) {
            c->mc[cls] = ar;
            c->ms[cls] = ai;
            c->mline[cls] = line_ctr;
            c->mvalid[cls] = 1u;
        }
        return 0;
    }

    if (usable) {
        if (k > 0u) {
            const float m2 = (pr * pr + pi * pi) * amp2;
            float e = 0.0f;
            if (m2 > 1e-24f) {
                e = (ai * pr - ar * pi) / sqrtf(m2);
            }
            c->turn += TG_SC_BETA * e / (float)k;
            if (c->turn > TG_SC_TURN_MAX) c->turn = TG_SC_TURN_MAX;
            if (c->turn < -TG_SC_TURN_MAX) c->turn = -TG_SC_TURN_MAX;
            c->mc[cls] = pr + TG_SC_ALPHA * (ar - pr);
            c->ms[cls] = pi + TG_SC_ALPHA * (ai - pi);
        } else {
            c->mc[cls] = ar;
            c->ms[cls] = ai;
        }
        c->mline[cls] = line_ctr;
        c->mvalid[cls] = 1u;
    } else if (was_locked && !locked) {
        c->mvalid[0] = c->mvalid[1] = 0u;
        c->turn = 0.0f;
        return 0;
    }

    if (!locked || !c->mvalid[cls]) return 0;

    /* Demodulate with the flywheel's burst (smoothed on good lines, predicted on noisy lines) */
    float fr = usable ? c->mc[cls] : pr;
    float fi = usable ? c->ms[cls] : pi;
    if (!usable && k == 0u) { fr = c->mc[cls]; fi = c->ms[cls]; }

    if (is_pal) {
        const int oth = cls ^ 1;
        if (c->mvalid[oth] && (line_ctr - c->mline[oth]) <= TG_SC_HOLD + 8u) {
            const float oang = c->turn * (float)(line_ctr - c->mline[oth]);
            const float otc = cosf(oang), ots = sinf(oang);
            const float or_ = c->mc[oth] * otc - c->ms[oth] * ots;
            const float oi_ = c->mc[oth] * ots + c->ms[oth] * otc;
            *out_mr = fr + or_;
            *out_mi = fi + oi_;
        } else {
            *out_mr = fr;
            *out_mi = fi;
        }
    } else {
        *out_mr = fr;
        *out_mi = fi;
    }

    if (out_usable) *out_usable = usable;
    *out_acc_gain = c->gain * ((float)c->sat_q8 * (1.0f / 256.0f));
    return 1;
}

#endif /* TG_ANALOG_SMART_COLOR_H */
