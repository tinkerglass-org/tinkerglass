// SPDX-License-Identifier: AGPL-3.0-or-later
/* Private to weak.c. All filtering stays within the current field. */
enum { ACTIVE = 240, NS = 976 };
typedef struct {
    double re, im;
} phasor;

static uint8_t studio(double x, int high) { return x <= 16 ? 16 : x >= high ? high : (uint8_t)(x + .5); }

/* The sync tip and back porch set the black level and scale. Use signed
 * phase steps only on a strong signal with a consistent line reference.
 * On very noisy FM the phase wraps, so use circular differences instead. */
typedef struct {
    double c[NS], s[NS], black, span;
    phasor ref;
    int mirror;
} carrier;

static int reference(carrier *t, const uint8_t *const rows[], const int offsets[], double omega) {
    for (int i = 0; i < NS; i++) {
        t->c[i] = cos(omega * i);
        t->s[i] = -sin(omega * i);
    }
    double re = 0, im = 0, porch = 0, tip = 0;
    int stable = 1;
    double image_re = 0, image_im = 0;
    for (int a = 0; a < ACTIVE; a += 20) {
        double u = 0, v = 0, energy = 0;
        for (int r = a; r < a + 20; r++) {
            const int8_t *p = (const int8_t *)rows[r];
            double avg = 0, x = 0, y = 0, mx = 0, my = 0;
            for (int j = 8; j < 64; j++) tip += p[j];
            for (int j = 124; j < 140; j++) porch += p[j];
            for (int j = 86; j < 119; j++) avg += p[j];
            for (int j = 86; j < 119; j++) {
                double z = p[j] - avg / 33;
                x += z * t->c[j];
                y += z * t->s[j];
                /* Alternating sign mixes the image at Fs/2 - fsc. */
                mx += (j & 1 ? -z : z) * t->c[j];
                my += (j & 1 ? -z : z) * t->s[j];
            }
            x /= 33;
            y /= 33;
            double c = cos(offsets[r] * omega), sn = -sin(offsets[r] * omega);
            /* Coherently integrate the image too. Incoherent noise at
             * the image frequency must not count towards burst strength. */
            double parity = (offsets[r] & 1) ? -1.0 : 1.0;
            image_re += parity * (mx * c - my * sn) / 33;
            image_im += parity * (mx * sn + my * c) / 33;
            u += x * c - y * sn;
            v += x * sn + y * c;
            energy += x * x + y * y;
        }
        /* Require both amplitude and coherence in every strip. A good
         * burst near the top must not colour a later dropout. */
        if (u * u + v * v < 20 * 20 * 1.5 * 1.5 || u * u + v * v < .65 * 20 * energy) stable = 0;
        re += u;
        im += v;
    }
    re /= ACTIVE;
    im /= ACTIVE;
    image_re /= ACTIVE;
    image_im /= ACTIVE;
    double image_power = image_re * image_re + image_im * image_im;
    t->black = porch / (ACTIVE * 16);
    t->span = t->black - tip / (ACTIVE * 56);
    const double power = re * re + im * im;
    if (t->span < 14 || t->span > 60) return 0;
    /* Interpolation splits burst power across the two carriers. Bound
     * the image contribution so a stronger interferer cannot force colour. */
    t->mirror = image_power > .25 * power && image_power <= power;
    const double evidence = power + (t->mirror ? image_power : 0);
    if (!stable || evidence < .011 * t->span * t->span || power > .14 * t->span * t->span) {
        t->ref = (phasor){0, 0};
        return 1;
    }
    /* The burst is negative cosine. Divide by its negative complex amplitude. */
    t->ref = (phasor){-re / power, im / power};
    return 1;
}

/* Luma for weak signals uses three short phase differences, centred
 * near mid-grey, averaged over six samples and three adjacent lines. */
static void weak_grey(const pr_weak *s, const uint8_t *const rows[], int y, uint8_t *out) {
    float sums[NS] = {0};
    for (int r = y - 1; r <= y + 1; r++) {
        const uint8_t *p = rows[r < 0 ? 1 : r >= ACTIVE ? ACTIVE - 2 : r];
        for (int j = 145; j < 956; j++) {
            unsigned a = p[j] - 44u, b = a + p[j - 1] - 44u, c = b + p[j - 2] - 44u;
            sums[j] += 2 * (s->sinlut[a & 255] + s->sinlut[b & 255]) + s->sinlut[c & 255];
        }
    }
    float acc = 0;
    for (int j = 145; j < 956; j++) {
        acc += sums[j];
        sums[j] = acc;
    }
    for (int x = 0; x < PR_WIDTH; x++) {
        int j = 146 + 2 * ((2 * x + 1) * 402 / (2 * PR_WIDTH));
        out[x] = studio(16 + (145 + (sums[j + 5] - sums[j - 1]) * 1024 / 288) * 219 / 255, 235);
    }
}

/* 17-tap raised cosine demodulation. Subtract local DC before projection
 * to keep a white voltage label from acquiring a coloured background. */
static void strong_pair(const carrier *t, const uint8_t *const rows[], const int offsets[], int y,
                        double omega, double step, uint8_t *out) {
    double cb[PR_WIDTH / 2] = {0}, cr[PR_WIDTH / 2] = {0}, weights[17];
    for (int i = -8; i <= 8; i++) weights[i + 8] = (1 + cos(M_PI * i / 8)) / 16;
    for (int r = y; r < y + 2; r++) {
        const int8_t *p = (const int8_t *)rows[r];
        double c = cos(omega * offsets[r]), sn = -sin(omega * offsets[r]);
        double u = c * t->ref.re - sn * t->ref.im, v = c * t->ref.im + sn * t->ref.re;
        double frac = offsets[r] - round(offsets[0] / step) * step - r * step;
        for (int x = 0; x < PR_WIDTH; x++) {
            /* Horizontal start at 9.6 us. Interpolate between samples
             * to avoid moving narrow glyphs as the line clock drifts. */
            /* Phase identifies the first sampled tip, on average half
             * a sample after the leading edge. Scale with the line clock. */
            double j = (147.456 + (x + .5) * 804.864 / PR_WIDTH) * step / L - .5 - frac;
            int i = (int)j;
            double f = j - i;
            double low = (p[i - 1] + p[i] + p[i + 1] + p[i + 2]) * .25;
            double slope = f < .5 ? p[i + 2] - p[i - 2] : p[i + 3] - p[i - 1];
            double luma = low + .25 * slope * (f - .5);
            *out++ = studio(16 + (luma - t->black) * 87.6 / t->span, 235);
            if ((x & 1) || (u == 0 && v == 0)) continue;
            double a = 0, b = 0;
            /* Half-rate interpolation can leave a second carrier 521 kHz
             * away. A symmetric 15-sample delay places a null there
             * after mixing. Keep normal full-rate video at full detail. */
            int shift = t->mirror && i >= 23 && i + 23 < NS ? 15 : 0;
            for (int offset = -shift; offset <= shift; offset += 15) {
                int center = i + offset;
                double weight = shift ? (offset ? .25 : .5) : 1;
                double dc = (p[center - 1] + p[center] + p[center + 1] + p[center + 2]) * .25;
                for (int k = center - 8; k <= center + 8; k++) {
                    double z = (p[k] - dc) * weights[k - center + 8] * weight;
                    a += z * t->c[k];
                    b += z * t->s[k];
                }
            }
            /* A luma edge can resemble a burst on one line. NTSC carrier
             * polarity reverses on the next line, while true chroma agrees
             * after referencing. Suppress a pair if the two disagree. */
            int q = x / 2;
            double blue = a * u - b * v, red = a * v + b * u;
            if (r == y) {
                cb[q] = blue;
                cr[q] = red;
            } else if (blue * cb[q] + red * cr[q] > 0) {
                cb[q] += blue;
                cr[q] += red;
            } else {
                cb[q] = cr[q] = 0;
            }
        }
    }
    for (int i = 0; i < PR_WIDTH / 2; i++) {
        /* 20 IRE burst, two summed lines and studio-range Cb/Cr.
         * Convert the composite U and V axes to colour differences. */
        *out++ = studio(128 + 22.4 * 2.032 * .564 * cb[i], 240);
        *out++ = studio(128 + 22.4 * 1.140 * .713 * cr[i], 240);
    }
}

static int weak_picture(pr_weak *s, const uint8_t *x, int l, double step) {
    const uint8_t *rows[ACTIVE];
    int offsets[ACTIVE];
    for (int r = 0; r < ACTIVE; r++) {
        offsets[r] = (int)lround((l + r) * step);
        rows[r] = x + offsets[r];
    }
    const double omega = 2 * M_PI * 227.5 / step;
    carrier t;
    int linear = reference(&t, rows, offsets, omega);
    for (int y = 0; y < ACTIVE; y += 2) {
        uint8_t packet[PR_RECORD], *out = packet + PR_HEADER;
        if (linear)
            strong_pair(&t, rows, offsets, y, omega, step, out);
        else {
            weak_grey(s, rows, y, out);
            weak_grey(s, rows, y + 1, out + PR_WIDTH);
            memset(out + 2 * PR_WIDTH, 128, PR_WIDTH);
        }
        pr_pack(packet, s->id, y, ACTIVE);
        if (s->sink(s->context, packet, PR_RECORD)) return -1;
    }
    return 0;
}
