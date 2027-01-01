// SPDX-License-Identifier: AGPL-3.0-or-later
/* Drive the production scanner through its radio boundary with phase-only frames. */
#include <assert.h>
#define main colour_test_main
#include "colour_test.c"
#undef main
#include "../gen/tg_analog_contract.h"
#undef TG_RECEIVER_LAYOUT
#define TG_RECEIVER_LAYOUT 2
#include "../pigeon/receiver.c"
#include "../view/scan.c"
#include "../view/pigeon_stream.h"
static enum { PICTURE, CLIPPED, CARRIER, NOISE, SHORT, LINES_ONLY, DROPPED, DEAF, RECORDING } stimulus;
static radio_frame_t frame;
static pigeon_clock_t arrival;
static unsigned blocks, kbps = 4000;
static uint32_t pos;
static double angle;
static int tuned, starts, stops, pending;
static FILE *recording;
static uint8_t phase;
int radio_open(void) { tuned = 0; return 0; }
void radio_close(void) { assert(starts == stops && !pending); }
int radio_tune(int mhz) {
    if (!tuned) assert(mhz == 5658);
    tuned = mhz;
    return mhz == 5658 && stimulus != DEAF ? 0 : -1;
}
int radio_start(int antennas, uint32_t flags) {
    assert(tuned == 5658 && antennas == RADIO_ALL && flags == RADIO_FLAGS);
    arrival = (pigeon_clock_t){0};
    blocks = 0;
    pos = 0; angle = 0; phase = 0; starts++;
    return 0;
}
void radio_stop(void) { stops++; }
void radio_done(void) { assert(pending); pending = 0; }
radio_frame_t *radio_next(int timeout_ms) {
    assert(!pending && timeout_ms > 0);
    int8_t steps[5120];
    if (stimulus == RECORDING) {
        if (fread(steps, 1, sizeof steps, recording) != sizeof steps) return NULL;
    } else for (size_t i = 0; i < sizeof steps; i++, pos++) {
        double value = composite(pos / FS, 1, .7);
        double step = -0.3 + .858 / 40 * value;
        if (stimulus == CLIPPED && value < -30) step = -110 * 2 * M_PI / 256;
        if (stimulus == LINES_ONLY) step = fmod(pos / FS, LINE) < 4.7e-6 ? -1.2 : 0;
        if (stimulus == CARRIER) step = .2;
        if (stimulus == NOISE || (stimulus == SHORT && pos > FS * .11)) step = gauss() * 2;
        int before = (int)lround(angle);
        angle += step * 256 / (2 * M_PI);
        steps[i] = (int8_t)((int)lround(angle) - before);
    }
    /* The sender batches four halves. Exercise the same loss accounting
     * with 6 ms of waveform delivered every 23.04 ms. */
    uint64_t t = 1000000ull + (blocks++ / 18 + 1) * 92160ull * 1000 / kbps;
    if (stimulus == DROPPED && blocks == 300)
        pigeon_account(&arrival, t, RADIO_RATE / 20, 1);
    frame.u.h.lost = pigeon_account(&arrival, t, sizeof steps, 0);
    frame.u.h.n = sizeof steps;
    frame.u.h.fmt = IQP_FMT_PHASE8;
    frame.u.h.peak = 127;  /* identical even for noise */
    phase = pigeon_phase(phase, steps, frame.u.bytes + sizeof frame.u.h, sizeof steps);
    pending = 1;
    return &frame;
}
int main(int argc, char **argv) {
    assert(argc >= 2);
    int stop = 0;
    bar = 1;
    for (pal = 0; pal <= 1; ++pal) {
        for (stimulus = PICTURE; stimulus <= LINES_ONLY; ++stimulus) {
            assert(scan(argv[1], 1, &stop) == 0);
            FILE *f = fopen(argv[1], "r");
            char row[128];
            assert(f && fgets(row, sizeof row, f) && fgets(row, sizeof row, f));
            int hit = -1;
            double quality;
            assert(sscanf(row, "R 1 5658 0x%*x %lf NA %d", &quality, &hit) == 2);
            printf("pal=%d case=%d sync=%.2f hit=%d\n", pal, stimulus, quality, hit);
            fflush(stdout);
            if (stimulus == LINES_ONLY) assert(quality > 90);
            assert(hit == (stimulus == PICTURE || stimulus == CLIPPED));
            assert(!fgets(row, sizeof row, f));
            fclose(f);
        }
    }
    assert(arrival.max_idle_us == 23040);
    double score = 0;
    pal = 0;
    stimulus = DROPPED;
    assert(phase_video(5658, &stop, &score) == -1);
    assert(pigeon_account(&arrival, 2000000, 5120, 1) == 0);
    assert(pigeon_account(&arrival, 2000000, 2048, 1) == 0);
    assert(pigeon_account(&arrival, 2000000, 5120, 0) == 7168);
    assert(pigeon_account(&arrival, 2000000, 5120, 0) == 0);
    kbps = 15360;
    stimulus = PICTURE;
    assert(phase_video(5658, &stop, &score) == 1 && arrival.max_idle_us == 6000);
    stimulus = DEAF;
    assert(scan(argv[1], 0, &stop) == -2);
    stop = 1;
    assert(scan(argv[1], 0, &stop) == -1);
    stop = 0;
    stimulus = RECORDING;
    for (int i = 2; i < argc; i++) {
        recording = fopen(argv[i], "rb");
        assert(recording);
        double score = 0;
        int hit = phase_video(5658, &stop, &score);
        printf("clip=%d sync=%.2f hit=%d\n", i - 1, score, hit);
        fclose(recording);
    }
    return 0;
}
