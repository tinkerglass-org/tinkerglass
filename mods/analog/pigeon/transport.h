// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_PR_TRANSPORT_H
#define TG_PR_TRANSPORT_H
#include "rows.h"

/* A control record uses the same framing as a row pair, with height zero.
 * The field ID holds the input batch sequence. No radio lock is implied. */
enum { PR_BATCH = 8, PR_IDLE = 65535, PR_PENDING = 0, PR_RAW = 1, PR_ROWS = 2, PR_BAD = 3 };
static inline unsigned pr_u16(const uint8_t *p) { return p[0] | ((unsigned)p[1] << 8); }
static inline uint32_t pr_u32(const uint8_t *p) { return pr_u16(p) | ((uint32_t)pr_u16(p+2) << 16); }
static inline int pr_idle(const uint8_t *p) {
    return pr_u16(p+8) == PR_IDLE && !pr_u16(p+10);
}
static inline int pr_geometry(const uint8_t *p) {
    unsigned y = pr_u16(p+8), h = pr_u16(p+10);
    return pr_u16(p+12) == PR_WIDTH &&
        (pr_idle(p) || ((h == 240 || h == 288) && y < h && !(y & 1)));
}
typedef struct {
    uint8_t prefix[4*PR_RECORD];
    unsigned size, at, valid, suspect, kind;
    uint32_t field;
    unsigned y;
} pr_probe;
/* Only classify the startup window. Never switch a running FM decoder
 * based on a coincidental magic string. The caller owns any buffered bytes. */
int pr_identify(pr_probe *probe, const uint8_t *bytes, unsigned count);

#ifdef CVBS_ROW_SINK
typedef struct {
    pr_encoder encoder;
    uint8_t batch[PR_BATCH*PR_RECORD];
    uint32_t sequence, samples;
    unsigned used;
    pr_sink write;
    void *context;
} pr_sender;
void pr_sender_init(pr_sender *, int, pr_sink, void *);
int pr_send(pr_sender *, const int8_t *, unsigned);
#endif
#endif
