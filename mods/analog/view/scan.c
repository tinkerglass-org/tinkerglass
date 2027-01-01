// SPDX-License-Identifier: AGPL-3.0-or-later
#include "scan.h"
#ifndef TG_RECEIVER_LAYOUT
#include "../gen/tg_analog_contract.h"
#endif
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "fm_cvbs_demod.h"
#include "radio.h"

/* As in channels.c */
const char SCAN_LETTER[SCAN_BANDS + 1] = "ABEFRLDUOHX";
const unsigned short SCAN_MHZ[SCAN_BANDS][8] = {
    { 5865, 5845, 5825, 5805, 5785, 5765, 5745, 5725 },
    { 5733, 5752, 5771, 5790, 5809, 5828, 5847, 5866 },
    { 5705, 5685, 5665, 5645, 5885, 5905, 5925, 5945 },
    { 5740, 5760, 5780, 5800, 5820, 5840, 5860, 5880 },
    { 5658, 5695, 5732, 5769, 5806, 5843, 5880, 5917 },
    { 5333, 5373, 5413, 5453, 5493, 5533, 5573, 5613 },
    { 5362, 5399, 5436, 5473, 5510, 5547, 5584, 5621 },
    { 5325, 5348, 5371, 5394, 5417, 5440, 5463, 5486 },
    { 5474, 5492, 5510, 5528, 5546, 5564, 5582, 5600 },
    { 5653, 5703, 5753, 5803, 5853, 5903, 5953, 6003 },
    { 4990, 5020, 5050, 5080, 5110, 5140, 5170, 5200 },
};

#define SCAN_GAIN   10
#define GAIN_STRONG (-20)
#define TRIES       8           /* strong channels decoded at most */
#define VIDEO_MS    60          /* of each */
#define LEVEL_FRAMES 24         /* 13 ms */
#define LEVEL_SKIP  8
#define VIDEO_LINES 600         /* of about 940 in that time */
#define SAME_MHZ    20          /* a transmitter is heard this far on either side */
#define MIDDLE_MHZ  (-0.35)     /* middle of sync tip and white against the channel's frequency, measured */

typedef struct { int mhz, gain, tried, candidate; double level; } spot_t;

#if TG_RECEIVER_LAYOUT == 2
#include "../pigeon/rows.h"
typedef struct {
    pr_receiver rx;
    unsigned streak, height;
    uint32_t field;
} row_scan_t;

static int scan_field(void *ctx, const uint8_t *p, unsigned n) {
    (void)p; (void)n;
    row_scan_t *s = ctx;
    if (s->height != s->rx.height || s->field + 1u != s->rx.field) s->streak = 0;
    s->height = s->rx.height;
    s->field = s->rx.field;
    ++s->streak;
    return 0;
}

/* One checked marker per 6 ms of source time, even in silence. Flush at
 * least 90 ms after tune, then measure 120 ms without borrowing old rows.
 * Take ownership of the first frame. The caller stops the radio. */
static int scan_rows(radio_frame_t *f, const volatile int *stop, double *score) {
    static row_scan_t s;
    memset(&s, 0, sizeof s);
    uint32_t lines = 0, timely = 0, vertical = 0, samples = 0;
    unsigned start = 0;
    for (unsigned reads = 0; f; ++reads) {
        unsigned n = f->u.h.n;
        int valid = f->u.h.fmt == RADIO_FMT_ROWS && n && n <= sizeof f->u.bytes - sizeof f->u.h;
        if (valid) pr_receive(&s.rx, f->u.bytes + sizeof f->u.h, n, start ? scan_field : NULL, &s);
        radio_done();
        if (!valid || *stop || s.rx.holes || reads >= 2048) break;
        if (!start && s.rx.batches >= 16) {
            start = s.rx.batches;
            lines = s.rx.lines;
            timely = s.rx.on_time;
            vertical = s.rx.vertical;
            samples = s.rx.samples;
        } else if (start && s.rx.batches - start >= 20) {
            unsigned count = s.rx.lines - lines, good = s.rx.on_time - timely;
            if (s.rx.samples - samples != (s.rx.batches - start) * 92160u || good > count) break;
            *score = count ? 100.0 * good / count : 0;
            return *score >= 50 && (s.rx.locked & 3) == 3 &&
                   s.rx.vertical - vertical >= 2 && s.streak >= 3;
        }
        f = radio_next(300);
    }
    return -1;
}

/* A peak of the FM discriminator is a frequency excursion, not signal power.
 * Discard queued data after tuning. Require line timing in two successive
 * windows so that a short remnant of the last channel cannot win. */
static int phase_video(int mhz, const volatile int *stop, double *score) {
    static fm_cvbs_demod_t demod;
    /* After acknowledgment allow for eight queued 92160-byte sender
     * batches plus 32 host transfers of 15360 bytes (80 ms in total). */
    const unsigned settle = RADIO_RATE / 1000 * 90, window = RADIO_RATE / 1000 * 40;
    if (radio_tune(mhz) < 0 || radio_start(RADIO_ALL, RADIO_FLAGS) < 0) return -1;
    fm_cvbs_init(&demod, RADIO_RATE, 1);
    unsigned samples = 0, fields = 0, skipped = 0, lost = 0, empty = 0;
    unsigned lines = 0, timely = 0, halves = 0, weak = 100;
    while (!*stop && halves < 2) {
        radio_frame_t *f = radio_next(300);
        if (!f) break;
        if (f->u.h.fmt == RADIO_FMT_ROWS) {
            int result = scan_rows(f, stop, score);
            radio_stop();
            return result;
        }
        const unsigned n = f->u.h.n;
        if (!n || n > sizeof f->u.bytes - sizeof f->u.h || f->u.h.fmt != IQP_FMT_PHASE8) {
            radio_done();
            if (++empty > 8) break;
            continue;
        }
        if (skipped < settle) {
            skipped += n;
            radio_done();
            continue;
        }
        if (f->u.h.lost > window - lost) { radio_done(); break; }
        if (f->u.h.lost) {
            lost += f->u.h.lost;
            fm_cvbs_skip(&demod, f->u.h.lost);
        }
        for (unsigned i = 0; i < n; i += 2048)
            fields += fm_cvbs_process_phase8(&demod, f->u.bytes + sizeof f->u.h + i, n-i < 2048 ? n-i : 2048);
        samples += n;
        radio_done();
        if (samples >= (halves + 1) * window) {
            unsigned count = demod.line_ctr - lines, good = demod.hsync_on_time - timely;
            unsigned pct = count ? 100 * good / count : 0;
            if (pct < weak) weak = pct;
            lines = demod.line_ctr;
            timely = demod.hsync_on_time;
            halves++;
        }
    }
    radio_stop();
    if (halves != 2) return -1;
    *score = weak;
    /* The decoder can free-run fields on periodic interference. Require
     * measured vertical cadence as well as both horizontal windows. */
    return demod.v_locked && weak >= 50 && fields >= 2 && fields <= 6 && lost <= samples / 5;
}
#else
static int cmp_level(const void *a, const void *b) {
    const double x = *(const double *)a, y = *(const double *)b;
    return (x > y) - (x < y);
}

/* The median of a few frames' peaks, or -1. Streams are short: the search has to run for a new tune. */
static double level(int mhz, int gain) {
    double v[LEVEL_FRAMES];
    int n = 0, skip = LEVEL_SKIP;
    radio_gain(gain);
    if (radio_tune(mhz) < 0 || radio_start(RADIO_ALL, RADIO_FLAGS) < 0) return -1;
    while (n < LEVEL_FRAMES) {
        radio_frame_t *f = radio_next(300);
        if (!f) break;
        if (skip) skip--;
        else if (f->u.h.n) v[n++] = f->u.h.peak;
        radio_done();
    }
    radio_stop();
    if (!n) return -1;
    qsort(v, (size_t)n, sizeof *v, cmp_level);
    return v[n / 2];
}

/* Video lines seen in VIDEO_MS, and the transmitter's offset from mhz */
static int video(int mhz, int gain, double *offset) {
    static fm_cvbs_demod_t d;
    uint32_t samples = 0;
    memset(&d, 0, sizeof d);
    fm_cvbs_init(&d, RADIO_RATE, 1);
    radio_gain(gain);
    if (radio_tune(mhz) < 0 || radio_start(RADIO_ALL, RADIO_FLAGS) < 0) return 0;
    while (samples < RADIO_RATE / 1000 * VIDEO_MS) {
        radio_frame_t *f = radio_next(300);
        if (!f) break;
        if (f->u.h.lost) fm_cvbs_skip(&d, f->u.h.lost);
        for (uint32_t o = 0; o < f->u.h.n; o += 4096)
            fm_cvbs_process_phase8(&d, f->u.bytes + sizeof f->u.h + o, f->u.h.n - o < 4096 ? f->u.h.n - o : 4096);
        samples += f->u.h.n;
        radio_done();
    }
    radio_stop();
    /* radians per sample: the sync tip, and white 2.5 sync heights above blanking */
    const double mhz_per = RADIO_RATE / 1e6 / (2 * M_PI);
    *offset = (d.sy_sync / 2097152.0 + d.sync_h_ema * 1.75) * mhz_per - MIDDLE_MHZ;
    return (int)d.hsync_count;
}

#endif

int scan(const char *path, int common, const volatile int *stop) {
    static spot_t s[SCAN_BANDS * 8];
    int n = 0, hits[SCAN_BANDS * 8], nhits = 0;
    if (radio_open() < 0) return -1;
    for (int b = 0; b < SCAN_BANDS; b++)
        for (int c = 0; c < 8; c++) {
            const int mhz = SCAN_MHZ[b][c];
            int i = 0;
            if ((common && b > 4) || mhz < 5472 || mhz > 5967) continue;
            while (i < n && s[i].mhz != mhz) i++;
            if (i == n) s[n++] = (spot_t){ .mhz = mhz };
        }
    int measured = 0;
#if TG_RECEIVER_LAYOUT == 2
#ifdef TG_RECEIVER_FIXED_MHZ
    /* Probe the nominal channel before a long sweep. Tuning can take seconds. */
    for (int i = 1; i < n; i++) if (s[i].mhz == TG_RECEIVER_FIXED_MHZ) {
        spot_t first = s[i];
        memmove(s + 1, s, (size_t)i * sizeof *s);
        s[0] = first;
        break;
    }
#endif
    for (int i = 0; i < n && !*stop; i++) {
        int video_lock = phase_video(s[i].mhz, stop, &s[i].level);
        if (video_lock < 0) { s[i].level = -1; continue; }
        measured++;
        s[i].candidate = video_lock;
    }
    for (;;) {
        int best = -1;
        for (int i = 0; i < n; i++)
            if (s[i].candidate && (best < 0 || s[i].level > s[best].level)) best = i;
        if (best < 0) break;
        hits[nhits++] = s[best].mhz;
        for (int i = 0; i < n; i++)
            if (abs(s[i].mhz - s[best].mhz) <= 8) s[i].candidate = 0;
    }
#else
    double sorted[SCAN_BANDS * 8];
    /* a radio that gives nothing on the first two channels gives nothing on the rest: it needs a new load */
    for (int i = 0; i < n && !*stop && (i < 2 || measured); i++) {
        /* the receiver takes in 10 MHz: 2 MHz further on is the same */
        int near = -1;
        for (int k = 0; k < i && near < 0; k++) if (abs(s[k].mhz - s[i].mhz) <= 2) near = k;
        if (near >= 0) { s[i].level = s[near].level; s[i].gain = s[near].gain; continue; }
        s[i].gain = SCAN_GAIN;
        s[i].level = level(s[i].mhz, SCAN_GAIN);
        if (s[i].level > 1200) { s[i].gain = GAIN_STRONG; s[i].level = level(s[i].mhz, GAIN_STRONG); }
        measured += s[i].level >= 0;
        if (s[i].level < 1) s[i].level = 1;
    }
    for (int i = 0; i < n; i++) sorted[i] = s[i].level *= pow(10, (SCAN_GAIN - s[i].gain) / 20.0);     /* all as at SCAN_GAIN */
    qsort(sorted, (size_t)n, sizeof *sorted, cmp_level);
    const double noise = n ? sorted[n / 4] : 1;
    for (int t = 0; t < TRIES && measured && !*stop; t++) {
        int best = -1;
        double off = 0;
        for (int i = 0; i < n; i++) if (!s[i].tried && (best < 0 || s[i].level > s[best].level)) best = i;
        if (best < 0 || s[best].level < noise * 2.5) break;
        const int gain = SCAN_GAIN + (int)lrint(20 * log10(450 / s[best].level));
        const int lines = video(s[best].mhz, gain, &off);
        const int is = lines > VIDEO_LINES && fabs(off) < 8;
        const int at = s[best].mhz + (is ? (int)lrint(off) : 0);
        fprintf(stderr, "scan: %d MHz level %.0f: %d lines, offset %+.1f%s\n", s[best].mhz, s[best].level, lines, off, is ? ", video" : "");
        if (is) hits[nhits++] = at;
        for (int i = 0; i < n; i++) if (i == best || (is && abs(s[i].mhz - at) <= SAME_MHZ)) s[i].tried = 1;
    }
#endif
    radio_close();
    if (*stop) return -1;
    if (!measured) { fprintf(stderr, "scan: the radio measured nothing\n"); return -2; }      /* the old results stay */

    char tmp[300];
    snprintf(tmp, sizeof tmp, "%s.tmp", path);
    FILE *f = fopen(tmp, "w");
    if (!f) return -1;
#if TG_RECEIVER_LAYOUT == 2
    fprintf(f, "# band ch freq_mhz nf_hex line_sync_pct est_dbm hit\n");
#else
    fprintf(f, "# band ch freq_mhz nf_hex rms est_dbm hit\n");
#endif
    for (int b = 0; b < SCAN_BANDS; b++)
        for (int c = 0; c < 8; c++) {
            int i = 0, hit = 0;
            while (i < n && s[i].mhz != SCAN_MHZ[b][c]) i++;
            if (i == n || (common && b > 4)) continue;
            for (int h = 0; h < nhits; h++) {           /* the channels nearest to the transmitter */
                int d = 1000;
                for (int k = 0; k < n; k++) if (abs(s[k].mhz - hits[h]) < d) d = abs(s[k].mhz - hits[h]);
                hit |= abs(s[i].mhz - hits[h]) == d;
            }
#if TG_RECEIVER_LAYOUT == 2
            if (s[i].level < 0) continue;
            fprintf(f, "%c %d %d 0x%04x %.2f NA %d\n", SCAN_LETTER[b], c + 1, s[i].mhz, 2284 + s[i].mhz - 5470, s[i].level, hit);
#else
            fprintf(f, "%c %d %d 0x%04x %.2f %d %d\n", SCAN_LETTER[b], c + 1, s[i].mhz, 2284 + s[i].mhz - 5470, s[i].level,
                    (int)lrint(20 * log10(s[i].level / 2047)) - SCAN_GAIN - 30, hit);
#endif
        }
    const int ok = !ferror(f);
    return fclose(f) == 0 && ok && rename(tmp, path) == 0 ? 0 : -1;
}
