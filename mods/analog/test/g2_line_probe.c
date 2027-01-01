// SPDX-License-Identifier: AGPL-3.0-or-later
/* Offline FM-S8 timing probe. A recurring horizontal pulse does not establish
 * vertical sync, a picture, signal strength or which transmitter was present.
 * Read one raw recording per invocation. No hardware or runtime dependencies. */
#include <math.h>
#include <stdint.h>
#include <stdio.h>

enum { HALF = 23040, BLOCK = 3 * HALF, MAX_BINS = 984 };
typedef struct { double re, im; } point;
typedef struct { int bins, numerator, denominator; const char *name; } timing;

static point lut[256];
static uint8_t samples[2 * BLOCK];
static point sub(point a, point b) { return (point){ a.re - b.re, a.im - b.im }; }
static point scale(point a, double x) { return (point){ a.re * x, a.im * x }; }
static double dot(point a, point b) { return a.re * b.re + a.im * b.im; }

static point mean(const point *p, int pos, int n) {
    return scale(sub(p[pos+n], p[pos]), 1.0/n);
}

/* Fold on the nominal line clock, retaining phase across windows. Circular
 * means keep a phase difference near +/-pi from averaging to zero. Compare
 * a 4.7 us tip against the porches on either side. */
static int fold(timing t, const uint8_t *data, uint64_t start, point *out) {
    point bins[MAX_BINS] = {0}, sums[MAX_BINS*2+1] = {0};
    int counts[MAX_BINS] = {0};
    int phase = (int)((start % t.numerator) * t.denominator % t.numerator);
    for (int i = 0; i < BLOCK; ++i) {
        int k = phase * t.bins / t.numerator;
        point z = lut[data[i]];
        bins[k].re += z.re;
        bins[k].im += z.im;
        counts[k]++;
        phase += t.denominator;
        if (phase >= t.numerator) phase -= t.numerator;
    }
    for (int i = 0; i < 2*t.bins; ++i) {
        int k = i % t.bins;
        point z = scale(bins[k], 1.0/counts[k]);
        sums[i+1] = sub(sums[i], scale(z, -1));
    }
    int peak = 0;
    for (int i = 0; i < t.bins; ++i) {
        point left = mean(sums, (i+t.bins-39)%t.bins, 39);
        point right = mean(sums, i+77, 57);
        point tip = mean(sums, i, 72);
        out[i] = sub(sub(tip, scale(left, .5)), scale(right, .5));
        if (dot(out[i], out[i]) > dot(out[peak], out[peak])) peak = i;
    }
    return peak;
}

int main(void) {
    /* NTSC 15.36 MHz / (315 MHz / 88 / 227.5), PAL 15.36 MHz / 15625. */
    const timing rates[] = {{976, 73216, 75, "ntsc"}, {983, 24576, 25, "pal"}};
    for (int i = 0; i < 256; ++i) {
        double a = i * (acos(-1.0)/128);
        lut[i] = (point){ cos(a), sin(a) };
    }
    puts("sample,standard,phase_bin,check_bin,contrast,held_out");
    uint64_t start = 0;
    while (fread(samples, 1, sizeof samples, stdin) == sizeof samples) {
        for (int i = 0; i < 2; ++i) {
            point a[MAX_BINS], b[MAX_BINS];
            int k = fold(rates[i], samples, start, a);
            int j = fold(rates[i], samples + BLOCK, start + BLOCK, b);
            double c = sqrt(dot(a[k], a[k]));
            /* Score the second block at the first block's phase and direction.
             * Searching again and reporting the largest value would reward noise. */
            double repeat = c > 1e-9 ? dot(a[k], b[k])/c : 0;
            printf("%llu,%s,%d,%d,%.6f,%.6f\n", (unsigned long long)start,
                   rates[i].name, k, j, c, repeat);
        }
        start += sizeof samples;
    }
    return !start || ferror(stdin) || fflush(stdout) != 0;
}
