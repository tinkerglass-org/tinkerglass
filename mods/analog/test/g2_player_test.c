// SPDX-License-Identifier: AGPL-3.0-or-later
/* Feed timed, fragmented USB payloads to the production queue and scanner. */
#include <assert.h>
#include "../pigeon/player.h"
#include "../pigeon/transport.h"
#include "../view/scan.c"

static pr_sender sender;
static uint8_t wire[6000000], y[PIC_W*PIC_H], uv[PIC_W*PIC_H/2];
static unsigned size, cursor, count, pending;
static radio_frame_t frame;
static scaler_t scaler;

static int store(void *ctx, const uint8_t *data, unsigned n) {
    (void)ctx;
    assert(size + n <= sizeof wire);
    memcpy(wire + size, data, n);
    size += n;
    return 0;
}

int radio_open(void) { return 0; }
void radio_close(void) {}
int radio_tune(int mhz) { return mhz == 5658 ? 0 : -1; }
int radio_start(int a, uint32_t f) { (void)a; (void)f; cursor = count = 0; return 0; }
void radio_stop(void) { assert(!pending); }
void radio_done(void) { assert(pending); pending = 0; }
radio_frame_t *radio_next(int timeout) {
    (void)timeout;
    assert(!pending);
    if (cursor == size) return NULL;
    const unsigned chunks[] = {1,12608,4095,1576,15360};
    unsigned n = chunks[count++ % 5];
    if (n > size - cursor) n = size - cursor;
    /* A short USB packet ends the transfer. Never coalesce a sequence
     * of idle batches into one timestamp followed by a synthetic stall. */
    for (unsigned j = (cursor / PR_RECORD + 1) * PR_RECORD; j < cursor + n; j += PR_RECORD)
        if (pr_idle(wire+j)) { n = j - cursor; break; }
    frame.u.h.n = n;
    frame.u.h.fmt = RADIO_FMT_ROWS;
    memcpy(frame.u.bytes + sizeof frame.u.h, wire + cursor, n);
    cursor += n;
    pending = 1;
    return &frame;
}

static unsigned consume(int height) {
    unsigned i = P.taken++ % FIELDS;
    field_t *f = &P.f[i];
    assert(P.state[i] == SHOW && P.lines[i] == height && f->h == height);
    picture_begin(&scaler, f);
    picture_across(&scaler, f, 0, height);
    picture_down(&scaler, f, y, uv, PIC_W, 0, PIC_H);
    unsigned at = (80 * PIC_H / height) * PIC_W;
    if (!P.clear[i]) {
        assert(y[at+390] == 16 && uv[at/2+720] == 128);
        return 0;
    }
    assert(y[at+1200] > y[at+390]+50 && y[at+390] > 55);
    assert(abs(uv[at/2+720]-128) + abs(uv[at/2+721]-128) > 8);
    return 1;
}

/* Compare every output sample with the scalar centre rule, including the
 * final chroma pair on the final line of an unaligned source. */
static void expansion(unsigned h) {
    static field_t f;
    static uint8_t raw[1 + PR_WIDTH * FIELD_H * 3 / 2];
    uint8_t *p = raw + 1;
    unsigned seed = 1023;
    for (unsigned i = 0; i < PR_WIDTH * h * 3 / 2; ++i) {
        seed = seed * 1664525u + 1013904223u;
        p[i] = seed >> 24;
    }
    pr_expand(&f, p, h, 1122);
    assert(f.t_us == 1122 && f.h == (int)h);
    for (unsigned l = 0; l < h; ++l) {
        for (unsigned x = 0; x < FIELD_W; ++x)
            assert(f.y[l][x] == p[l*PR_WIDTH + (2*x+1)*PR_WIDTH/(2*FIELD_W)]);
        for (unsigned x = 0; x < FIELD_W/2; ++x) {
            unsigned i = (h+l/2)*PR_WIDTH + 2*((2*x+1)*PR_WIDTH/(2*FIELD_W));
            assert(f.c[0][l][x] == p[i] && f.c[1][l][x] == p[i+1]);
        }
    }
}

static int blank_calls;
static int push_blank(void) {
    assert(!pthread_mutex_trylock(&P.mu));
    assert(!pthread_mutex_unlock(&P.mu));
    return ++blank_calls == 3 ? 0 : -1;
}

static void backlog(void) {
    pthread_mutex_lock(&P.mu);
    /* Consumer paused for two NTSC field periods, including a ring boundary. */
    P.taken = FIELDS - 1;
    P.begun = P.taken + FIELDS;
    for (unsigned j = 0; j < FIELDS; j++) {
        unsigned i = (P.taken + j) % FIELDS;
        P.state[i] = SHOW;
        P.clear[i] = 1;
        P.f[i].t_us = 1000000 + 16683 * j;
    }
    row_select(1033400);
    assert(P.taken == P.begun - 1 && row_superseded == 2);
    assert(P.f[P.taken % FIELDS].t_us == 1033366 && !row_expired);
    row_select(1133365);
    assert(P.taken == P.begun - 1);
    row_select(1133366);
    assert(P.taken == P.begun && row_expired == 1);

    /* A queued blank supersedes stale pictures but never expires itself. */
    unsigned i = P.taken % FIELDS, next = (P.taken + 1) % FIELDS;
    P.begun += 2;
    P.clear[next] = 0;
    P.state[i] = GROWING;
    row_select(2000000);
    assert(P.begun - P.taken == 2);
    P.state[i] = SHOW;
    row_select(2000000);
    assert(P.taken == P.begun - 1 && !P.clear[P.taken % FIELDS]);
    assert(row_superseded == 3 && row_expired == 1);
    /* No free display buffer, a rejected push, then success. */
    assert(row_blank(push_blank) < 0 && P.taken == P.begun - 1);
    assert(row_blank(push_blank) < 0 && P.taken == P.begun - 1);
    assert(row_blank(push_blank) == 1 && P.taken == P.begun);
    assert(!row_blank(push_blank) && blank_calls == 3);

    /* A fresh picture beats a pending retry. */
    P.clear[P.begun++ % FIELDS] = 0;
    assert(row_blank(push_blank) < 0);
    unsigned fresh = P.begun++ % FIELDS;
    P.clear[fresh] = 1;
    P.f[fresh].t_us = 2100000;
    row_select(2100010);
    assert(P.taken == P.begun-1 && P.taken % FIELDS == fresh);
    assert(!row_blank(push_blank) && blank_calls == 4);
    P.begun = P.taken = 0;
    pthread_mutex_unlock(&P.mu);
}

int main(int argc, char **argv) {
    expansion(240);
    expansion(288);
    backlog();
    assert(argc == 2);
    int h = atoi(argv[1]);
    static int8_t input[92160];
    pr_sender_init(&sender, 0, store, NULL);
    unsigned n;
    while ((n = fread(input, 1, sizeof input, stdin))) assert(!pr_send(&sender, input, n));
    pr_probe probe = {0};
    assert(pr_identify(&probe, wire, size) == PR_ROWS);
    int stop = 0;
    double score;
    assert(phase_video(5658, &stop, &score) == !!h);
    assert(phase_video(5800, &stop, &score) < 0);
    picture_init(PIC_W, PIC_H);
    radio_start(0,0);
    unsigned shown = 0;
    while (radio_next(20)) {
        frame.t_us = 200000 + row_rx.batches * 23040;
        assert(row_feed(&frame, frame.t_us));
        radio_done();
        while (P.taken < P.begun) shown += consume(h);
        if (shown >= 3) assert(row_tick(frame.t_us));
    }
    if (!h) { assert(!shown && !row_tick(frame.t_us)); return 0; }
    assert(shown == (h == 240 ? 12 : 8));
    uint64_t end = row_video.last + 100000;
    assert(row_tick(end - 1));
    unsigned old = P.begun;
    P.begun += FIELDS;
    assert(!row_tick(end) && P.begun == old + FIELDS);
    P.taken += FIELDS;
    assert(!row_tick(end+1) && P.begun == P.taken+1 && !consume(h));
    assert(!row_tick(end+2) && P.begun == P.taken);
    assert(!pr_track(&row_video, h, row_video.id, end+3));
    /* Bad record in the first complete field. Reacquire later fields. */
    for (unsigned i=0; i<size; i+=PR_RECORD)
        if (pr_u16(wire+i+8) == 8) { wire[i+20] ^= 7; break; }
    radio_start(0,0);
    unsigned again = 0;
    while (radio_next(20)) {
        frame.t_us = end + 5000 + row_rx.batches * 23040;
        assert(row_feed(&frame, frame.t_us));
        radio_done();
        while (P.taken < P.begun) again += consume(h);
    }
    assert(row_rx.discarded && again == shown-1 && row_tick(frame.t_us));
    wire[PR_RECORD+16] ^= 1;
    size = PR_RECORD*2;
    assert(phase_video(5658, &stop, &score) < 0);
    printf("%d lines, %u scaled fields, %u recovered\n", h, shown, again);
}
