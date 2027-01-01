// SPDX-License-Identifier: AGPL-3.0-or-later
/* Host replay, one independent signed FM recording on stdin. Simulated
 * arrival follows delivered sample count, including any repeated time. */
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../pigeon/weak.h"
#include "../pigeon/player.h"

static radio_frame_t fragment;
static scaler_t scaler;
static uint8_t y[PIC_W * PIC_H], uv[PIC_W * PIC_H / 2];
static uint64_t samples;
static unsigned packets, displayed, ready, expirations, restarts;
static int write_pixels;

static int packet(void *ctx, const uint8_t *data, unsigned n) {
    (void)ctx;
    assert(n == PR_RECORD);
    for (unsigned i = 0; i < n;) {
        unsigned part = (i + packets * 3) % 483 + 1;
        if (part > n - i) part = n - i;
        fragment.t_us = 1000000 + samples * 100 / 1536;
        if (row_arrival && fragment.t_us - row_arrival >= 100000) ++restarts;
        fragment.u.h.fmt = RADIO_FMT_ROWS;
        fragment.u.h.n = part;
        memcpy(fragment.u.bytes + sizeof fragment.u.h, data + i, part);
        if (!row_feed(&fragment, fragment.t_us)) return -1;
        i += part;
    }
    ++packets;
    while (P.begun > P.taken) {
        unsigned i = P.taken++ % FIELDS;
        field_t *f = &P.f[i];
        if (!P.clear[i] || P.state[i] != SHOW || f->h != 240) return -1;
        picture_begin(&scaler, f);
        picture_across(&scaler, f, 0, 240);
        picture_down(&scaler, f, y, uv, PIC_W, 0, PIC_H);
        ++displayed;
        ready += row_tick(fragment.t_us);
        fprintf(stderr, "field=%u input=%llu streak=%u\n", row_rx.field, (unsigned long long)samples,
                row_video.streak);
        if (write_pixels && (fwrite(y, 1, sizeof y, stdout) != sizeof y ||
                             fwrite(uv, 1, sizeof uv, stdout) != sizeof uv))
            return -1;
    }
    return 0;
}

static int stop(void *ctx, const uint8_t *data, unsigned n) {
    (void)data;
    (void)n;
    return ++*(int *)ctx == 7;
}

/* Exercise declared input loss, a short sink write, and separate states. */
static int lifecycle(void) {
    static int8_t block[1050000];
    int calls = 0;
    if (fread(block, 1, sizeof block, stdin) != sizeof block) return 1;
    pr_weak *bad = pr_weak_new(stop, &calls), *ok = pr_weak_new(packet, NULL);
    assert(ok && bad && !pr_weak_new(NULL, NULL));
    assert(!pr_weak_feed(ok, NULL, 0) && pr_weak_feed(ok, NULL, 1) < 0);
    assert(!pr_weak_feed(ok, block, 700000) && !packets);
    pr_weak_gap(ok);
    assert(!pr_weak_feed(ok, block + 700000, 350000) && !packets);
    assert(pr_weak_feed(bad, block, sizeof block) < 0 && calls == 7);
    pr_weak_gap(bad);
    assert(pr_weak_feed(bad, block, sizeof block) < 0 && calls == 7);
    for (unsigned i = 0; i < 2; i++) {
        pr_weak_gap(ok);
        unsigned before = displayed;
        for (unsigned j = 0; j < sizeof block; j += 25) {
            samples += 25;
            assert(!pr_weak_feed(ok, block + j, 25));
        }
        assert(displayed == before + 2 && row_video.streak == 2);
    }
    pr_weak_free(ok);
    pr_weak_free(bad);
    return 0;
}

int main(int argc, char **argv) {
    picture_init(PIC_W, PIC_H);
    if (argc == 2 && !strcmp(argv[1], "--self-test")) return lifecycle();
    write_pixels = argc == 2 && !strcmp(argv[1], "--nv12");
    if (argc != 1 && !write_pixels) return 2;
    pr_weak *encoder = pr_weak_new(packet, NULL);
    if (!encoder) return 1;
    int8_t block[8191];
    unsigned n;
    int failed = 0;
    while ((n = fread(block, 1, sizeof block, stdin))) {
        samples += n;
        /* Tick even during silence. Consume a queued black frame on expiry
         * without counting it as decoded video or saving it to the replay. */
        row_tick(1000000 + samples * 100 / 1536);
        if (P.begun > P.taken) {
            if (P.clear[P.taken++ % FIELDS]) {
                failed = 1;
                break;
            }
            ++expirations;
        }
        if (pr_weak_feed(encoder, block, n)) {
            failed = 1;
            break;
        }
    }
    pr_weak_free(encoder);
    if (failed || !samples || ferror(stdin) || fflush(stdout)) return 1;
    if (row_video.streak &&
        (row_tick(row_video.last + 100000) || P.begun != P.taken + 1 || P.clear[P.taken % FIELDS]))
        return 1;
    fprintf(stderr, "pairs=%u fields=%u ready=%u discarded=%u expirations=%u\n", packets, displayed,
            ready, row_rx.discarded, expirations);
    return displayed != row_rx.complete || packets != displayed * 120 || row_rx.discarded != restarts;
}
