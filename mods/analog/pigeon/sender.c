// SPDX-License-Identifier: AGPL-3.0-or-later
#include "transport.h"
#include <string.h>

static int drain(pr_sender *s) {
    if (!s->used) return 0;
    int rc = s->write(s->context, s->batch, s->used);
    s->used = 0;
    return rc;
}
static int append(void *ctx, const uint8_t *p, unsigned n) {
    pr_sender *s = ctx;
    if (n != PR_RECORD || s->used > sizeof s->batch - n) return -1;
    memcpy(s->batch + s->used, p, n);
    s->used += n;
    return s->used == sizeof s->batch ? drain(s) : 0;
}
void pr_sender_init(pr_sender *s, int invert, pr_sink write, void *ctx) {
    s->write = write;
    s->context = ctx;
    s->used = s->sequence = s->samples = 0;
    pr_init(&s->encoder, invert, append, s);
}

static void put32(uint8_t *p, uint32_t v) {
    for (int i = 0; i < 4; ++i) p[i] = v >> (8*i);
}

/* A 92,160-sample input batch is 6 ms. Every batch gets a sequence
 * marker even with no signal. Keep output writes below one host URB. */
int pr_send(pr_sender *s, const int8_t *samples, unsigned n) {
    if (!n || !samples || s->encoder.failed) return -1;
    uint8_t *p = s->batch;
    memset(p, 0, PR_RECORD);
    memcpy(p, "PRW1", 4);
    put32(p+4, s->sequence++);
    /* Snapshot before the new input. Keep these even when lock is absent
     * so a bench capture can localize a failure on either side of USB. */
    const fm_cvbs_demod_t *d = &s->encoder.demod;
    put32(p+16, s->samples);
    put32(p+20, s->encoder.stale);
    put32(p+24, d->line_ctr);
    put32(p+28, d->hsync_on_time);
    put32(p+32, d->vsync_count);
    put32(p+36, s->encoder.emitted);
    p[40] = !!d->hsync_locked | (!!d->v_locked << 1);
    s->samples += n;
    p[8] = p[9] = 255;
    p[12] = PR_WIDTH & 255; p[13] = PR_WIDTH >> 8;
    unsigned check = pr_check(p);
    p[14] = check; p[15] = check >> 8;
    s->used = PR_RECORD;
    if (pr_feed(&s->encoder, samples, n) || drain(s)) {
        s->encoder.failed = 1;
        return -1;
    }
    return 0;
}
