// SPDX-License-Identifier: AGPL-3.0-or-later
/* Experimental host replay. Acquire horizontal timing over 768 lines, refine
 * with the NTSC burst and require recurring vertical serrations. No fixed
 * file offsets and no claims about absolute RF power. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <math.h>
#include "weak_overlap.h"
#include "weak.h"
/* Window is just under three fields. Search every 128 lines until lock.
 * The overlap detector allows three tiles of jitter and eight quiet tiles. */
enum { N = 768, W = 753000, HOP = 124956, HOLD = OV_LAG + (OV_QUIET + 3) * OV_TILE, TILE = OV_TILE };
/* Nominal samples per line at 227.5 cycles per line. */
static const double rate = 15360000., fc = 315e6 / 88, L = 227.5 * 15360000. / (315e6 / 88);
struct pr_weak {
    uint8_t window[W], lag[HOLD * 2 + TILE];
    float sinlut[256];
    unsigned nbuf, pos, laglen, partial;
    uint64_t base, last;
    unsigned odd;
    uint32_t id;
    int failed, tracking;
    ov_state detector;
    pr_sink sink;
    void *context;
};
#include "weak_picture.h"

static double score_h(const pr_weak *s, const uint8_t *x, double step, int *phase) {
    float v[976] = {0};
    for (int l = 0; l < N; l++) {
        const uint8_t *p = x + (int)lround(step * l);
        for (int j = 0; j < 976; j++) v[j] += s->sinlut[p[j]];
    }
    double sum = 0, avg = 0;
    for (int i = 0; i < 976; i++) {
        avg += v[i];
        if (i < 72) sum += v[i];
    }
    double low = sum;
    *phase = 0;
    for (int i = 1; i < 976; i++) {
        sum += v[(i + 71) % 976] - v[i - 1];
        if (sum < low) {
            *phase = i;
            low = sum;
        }
    }
    return (avg / 976 - low / 72) / N;
}
static double score_b(const pr_weak *s, const uint8_t *x, double step, int k, double *hz) {
    double xr[N], xi[N], co[34], si[34], energy = 0;
    const double omega = 2 * M_PI * fc / rate;
    for (int j = 0; j < 34; j++) {
        co[j] = cos(j * omega);
        si[j] = -sin(j * omega);
    }
    for (int l = 0; l < N; l++) {
        int t = lround(l * step) + k + 84;
        double avg = 0, a = 0, b = 0;
        for (int j = 0; j < 34; j++) avg += s->sinlut[x[t + j]];
        for (int j = 0; j < 34; j++) {
            double z = s->sinlut[x[t + j]] - avg / 34;
            a += z * co[j];
            b += z * si[j];
        }
        double c = cos(t * omega), sn = -sin(t * omega);
        xr[l] = a * c - b * sn;
        xi[l] = b * c + a * sn;
        energy += a * a + b * b;
    }
    double best = 0;
    *hz = 0;
    /* The 768-line window resolves about 20 Hz. Find its strongest
     * lobe on a 12 Hz grid, then refine only the selected vicinity. */
    for (int pass = 0; pass <= 1; pass++) {
        int center = (int)*hz, span = pass ? 12 : 636, stride = pass ? 4 : 12;
        for (int f = center - span; f <= center + span; f += stride) {
            double angle = 2 * M_PI * f * step / rate, c = cos(angle), sn = sin(angle), a = 0, b = 0;
            for (int l = 0; l < N; l++) {
                double t = a * c - b * sn + xr[l];
                b = b * c + a * sn + xi[l];
                a = t;
            }
            double p = a * a + b * b;
            if (p > best) {
                best = p;
                *hz = f;
            }
        }
    }
    if (best < (N * 34 * .006) * (N * 34 * .006)) return 0;
    return best / (energy + 1e-12);
}
/* Check the rows themselves. A search window may still include enough
 * previously good video to score highly after the signal goes away. */
static int fresh(const pr_weak *s, const uint8_t *x, int k, int l, double step) {
    /* Avoid reporting the first partial field when a window opens on
     * noise. Require a horizontal train before the vertical interval. */
    if (l < 40) return 0;
    double sync = 0, active = 0;
    for (int y = l - 40; y < l - 24; y++) {
        const uint8_t *z = x + k + lround(step * y);
        for (int j = 6; j < 66; j++) sync += s->sinlut[z[j]];
        for (int j = 196; j < 256; j++) active += s->sinlut[z[j]];
    }
    if (active / (16 * 60) - sync / (16 * 60) < .035) return 0;
    /* A silent or missing tail can still pass a whole-field average.
     * Reject flat line starts. On a strong incoming signal also require
     * a train at the end, before accepting the lower OSD rows. */
    double tail = 0, first_tip = 0;
    for (int a = 0; a < 240; a += 60) {
        double lo = 0, high = 0;
        for (int y = a; y < a + 60; y++) {
            const uint8_t *z = x + k + lround(step * (l + y));
            if (!memcmp(z, z + 1, 140)) return 0;
            for (int i = 6; i < 66; i++) {
                if (y >= 236) tail += s->sinlut[z[190 + i]] - s->sinlut[z[i]];
                lo += s->sinlut[z[i]];
                high += s->sinlut[z[190 + i]];
            }
        }
        if (!a) first_tip = lo / (60 * 60);
        if ((high - lo) / (60 * 60) < .035) return 0;
    }
    return first_tip > -.4 || tail / (4 * 60) > .15;
}

static void probe(pr_weak *s) {
    const uint8_t *x = s->window;
    int k;
    double hz;
    double h = score_h(s, x, L, &k);
    if (h < .04) return;
    double b = score_b(s, x, L, k, &hz);
    if (b < 10) return;
    double step = 227.5 * rate / (fc + hz);
    if (step < 975 || step > 977) return;
    /* Only repeated identical calculations are skipped. The burst and
     * line phase have already been evaluated at the nominal line period. */
    if (step != L) {
        h = score_h(s, x, step, &k);
        b = score_b(s, x, step, k, &hz);
    }
    if (b < 12 || h < .04) return;
    const double refined = 227.5 * rate / (fc + hz);
    if (refined < 975 || refined > 977) return;
    if (refined != step && score_h(s, x, refined, &k) < .04) return;
    step = refined;
    /* At 977 samples per line even the last half-line plus phase fits. */
    _Static_assert(977 * N + 976 <= W, "timing search bounds");
    double q[2 * N] = {0}, pulse[2 * N], slit[2 * N];
    double rolling = 0;
    for (int i = 0; i < 2 * N; i++) {
        const uint8_t *z = x + k + lround(i * step / 2);

        double body = 0, gap = 0;
        for (int j = 91; j < 405; j++) body -= s->sinlut[z[j]];
        for (int j = 425; j < 479; j++) gap -= s->sinlut[z[j]];
        pulse[i] = body / 314;
        slit[i] = gap / 54;
        rolling += 2 * pulse[i] - slit[i];
        if (i >= 6) rolling -= 2 * pulse[i - 6] - slit[i - 6];
        if (i >= 5) q[i - 5] = rolling / 6;
    }
    int p = -1;
    double best = 0;
    for (int i = 0; i < 525; i++) {
        double total = 0;
        int count = 0, good = 0;
        for (int j = i; j <= 2 * N - 6; j += 525) {
            total += q[j];
            count++;
            good += q[j] > .075;
        }
        if (good >= 2 && total / count > best) {
            best = total / count;
            p = i;
        }
    }
    if (p < 0 || best < .085) return;
    /* During a track, the next vertical serrations must land on the
     * alternating half-line grid. An isolated high contrast edge cannot move it. */
    if (s->tracking && s->base < s->last + 240000) {
        long half = lround((s->last + 262.5 * step - (s->base + k)) / step) * 2 - 40;
        int nearest = -1;
        for (long i = half - 1; i <= half + 1; i++) {
            if (i >= 0 && i <= 2 * N - 6 && (nearest < 0 || q[i] > q[nearest])) nearest = (int)i;
        }
        if (nearest < 0 || q[nearest] < .06) return;
        p = nearest;
    }
    /* Absolute levels can confuse a dark but unframed scene with a
     * vertical interval. Confirm local contrast at the selected phase
     * before accepting rows. Preserve the ranking of timing candidates. */
    double contrast = 0, serration = 0;
    int votes = 0;
    for (int i = p % 525; i < 2 * N - 11; i += 525) {
        if (i < 6) continue;
        for (int j = i; j < i + 6; j++) {
            contrast += pulse[j] - (pulse[j - 6] + pulse[j + 6]) / 2;
            serration += pulse[j] - slit[j];
            votes++;
        }
    }
    if (votes < 12 || contrast < .025 * votes || serration < .025 * votes) return;
    for (int a = p; a <= 2 * N - 6; a += 525) {
        int l = (a + 1) / 2 + 20;
        if (l + 240 > N || q[a] < .06 || !fresh(s, x, k, l, step)) continue;
        uint64_t t = s->base + k + lround(step * l);
        if (s->tracking && t < s->last + 200000) continue;
        /* A noisy serration can shift the best peak by one row. While the
         * next independently validated interval is on time, alternate
         * long and short fields relative to the previous validated field. */
        if (s->tracking && t - s->last >= 254000 && t - s->last <= 258500) {
            long line = lround((s->last + (s->odd ? 262 : 263) * step - (s->base + k)) / step);
            if (labs(line - l) > 2 || line < 36 || line + 240 > N) continue;
            l = (int)line;
            t = s->base + k + lround(step * l);
            if (!fresh(s, x, k, l, step)) continue;
            s->odd ^= 1;
        } else {
            s->odd = a & 1;
        }
        /* Missing a field must break the receiver's consecutive-ID streak. */
        if (s->tracking && (t - s->last < 254000 || t - s->last > 258500)) ++s->id;
        ++s->id;
        if (weak_picture(s, x + k, l, step)) {
            s->failed = 1;
            return;
        }
        s->last = t;
        s->tracking = 1;
    }
}

pr_weak *pr_weak_new(pr_sink sink, void *context) {
    if (!sink) return NULL;
    pr_weak *s = calloc(1, sizeof *s);
    if (!s) return NULL;
    s->sink = sink;
    s->context = context;
    for (int i = 0; i < 256; i++) s->sinlut[i] = sin(i * M_PI / 128);
    return s;
}

void pr_weak_gap(pr_weak *s) {
    s->base = s->last = 0;
    s->odd = s->tracking = s->nbuf = s->pos = s->laglen = s->partial = 0;
    memset(&s->detector, 0, sizeof s->detector);
    ++s->id;
}

void pr_weak_free(pr_weak *s) { free(s); }

/* Feed only complete comparison tiles to the detector. Hold the longest
 * candidate plus its confirmation interval, preserving raw detector history
 * even when the picture clock discards a duplicate. */
int pr_weak_feed(pr_weak *s, const int8_t *in, unsigned count) {
    if (!s || s->failed || (count && !in)) return -1;
    while (count) {
        unsigned n = TILE - s->partial;
        if (n > count) n = count;
        uint8_t *p = s->lag + s->pos + s->laglen;
        memcpy(p + s->partial, in, n);
        s->partial += n;
        in += n;
        count -= n;
        if (s->partial < TILE) break;
        s->partial = 0;
        s->laglen += TILE;
        uint64_t cut = 0;
        ov_tile(&s->detector, p, &cut);
        if (cut) {
            uint64_t start = s->detector.seen - s->laglen;
            if (cut < start || cut + OV_LAG > s->detector.seen) {
                s->failed = 1;
                return -1;
            }
            unsigned offset = (unsigned)(cut - start);
            uint8_t *to = s->lag + s->pos + offset;
            memmove(to, to + OV_LAG, s->laglen - offset - OV_LAG);
            s->laglen -= OV_LAG;
        }
        while (s->laglen > HOLD) {
            n = s->laglen - HOLD;
            if (n > W - s->nbuf) n = W - s->nbuf;
            memcpy(s->window + s->nbuf, s->lag + s->pos, n);
            s->nbuf += n;
            s->pos += n;
            s->laglen -= n;
            if (s->nbuf == W) {
                const uint64_t prior = s->last;
                probe(s);
                if (s->failed) return -1;
                /* last marks the first active line. Probe after the next
                 * field's 240 lines. Six extra lines cover window padding,
                 * line rounding and drift. A miss resumes normal search. */
                unsigned hop = HOP;
                if (s->last != prior) {
                    const uint64_t target = s->last + (uint64_t)((262.5 + 240 + 6) * L);
                    const uint64_t end = s->base + W;
                    if (target > end && target - end < W) hop = (unsigned)(target - end);
                }
                memmove(s->window, s->window + hop, W - hop);
                s->nbuf -= hop;
                s->base += hop;
            }
        }
        if (s->pos >= HOLD) {
            memmove(s->lag, s->lag + s->pos, s->laglen);
            s->pos = 0;
        }
    }
    return 0;
}
