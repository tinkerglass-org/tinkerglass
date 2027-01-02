// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_PIGEON_PLAYER_H
#define TG_PIGEON_PLAYER_H
#include "field.h"
#include "../view/radio.h"
#include "../view/field_queue.h"

static pr_receiver row_rx;
static pr_video row_video;
static uint64_t row_arrival;
static unsigned row_superseded, row_expired;

/* Scaler only, with P.mu held, before taking ownership of a slot. PRW1
 * publishes complete fields. During a backlog use the latest one, including
 * an expiry blank. Never advance past an unfinished field or reuse a slot
 * already being scaled. */
static inline void row_select(uint64_t now) {
    unsigned skipped = 0, expired = 0;
    while (P.begun != P.taken) {
        unsigned i = P.taken % FIELDS;
        if (P.state[i] != SHOW) break;
        if (P.begun - P.taken > 1 && P.state[(P.taken + 1) % FIELDS] == SHOW) {
            ++skipped;
        } else if (P.clear[i] && now >= P.f[i].t_us && now - P.f[i].t_us >= 100000) {
            ++expired;
        } else break;
        ++P.taken;
    }
    if (skipped) __atomic_fetch_add(&row_superseded, skipped, __ATOMIC_RELAXED);
    if (expired) __atomic_fetch_add(&row_expired, expired, __ATOMIC_RELAXED);
}

/* Scaler only, with P.mu held. Keep an expiry blank until the display
 * accepts it or a newer picture supersedes it. Keep ownership of the
 * slot while the display runs, without blocking the producer. */
static inline int row_blank(int (*push)(void)) {
    const unsigned i = P.taken % FIELDS;
    if (P.taken == P.begun || P.state[i] != SHOW || P.clear[i]) return 0;
    pthread_mutex_unlock(&P.mu);
    const int ok = push() == 0;
    pthread_mutex_lock(&P.mu);
    if (ok) ++P.taken;
    return ok ? 1 : -1;
}

/* One producer. Reserve the next unused slot without holding the mutex
 * while expanding NV12. The scaler can only see it after publication. */
static int row_picture(void *ctx, const uint8_t *p, unsigned n) {
    const uint64_t at = *(const uint64_t *)ctx;
    unsigned h = p ? row_rx.height : row_video.height;
    if ((h != 240 && h != 288) || (p && n != PR_WIDTH * h * 3 / 2)) return -1;
    pthread_mutex_lock(&P.mu);
    unsigned i = P.begun % FIELDS;
    int full = P.quit || P.begun - P.taken >= FIELDS;
    pthread_mutex_unlock(&P.mu);
    if (full || (p && !pr_track(&row_video, h, row_rx.field, at))) return -1;
    pr_expand(&P.f[i], p, h, at);
    pthread_mutex_lock(&P.mu);
    P.lines[i] = (int)h;
    P.sent[i] = (double)at;
    P.state[i] = SHOW;
    P.clear[i] = p != NULL;
    ++P.begun;
    pthread_cond_broadcast(&P.cv);
    pthread_mutex_unlock(&P.mu);
    return 0;
}

/* A packet is a fragment, not necessarily the start of a record. Never
 * combine a partial field from before a stall with newly arrived rows. */
static int row_feed(const radio_frame_t *r, uint64_t now) {
    const unsigned n = r->u.h.n;
    if (r->u.h.fmt != RADIO_FMT_ROWS || !n || n > sizeof r->u.bytes - sizeof r->u.h) return 0;
    uint64_t at = r->t_us;
    if (at > now || now - at >= 100000 || (row_arrival && (at < row_arrival || at - row_arrival >= 100000))) {
        row_rx.used = row_rx.next = 0;
        ++row_rx.discarded;
        if (at > now || now - at >= 100000) return 1;
    }
    row_arrival = at;
    pr_receive(&row_rx, r->u.bytes + sizeof r->u.h, n, row_picture, &at);
    return 1;
}

static int row_tick(uint64_t now) {
    if (pr_fresh(&row_video, now)) return row_video.streak >= 3;
    /* Retry a black field if the scaler was full at the deadline. */
    if (row_video.streak && !row_picture(&now, NULL, 0)) row_video.streak = 0;
    return 0;
}
#endif
