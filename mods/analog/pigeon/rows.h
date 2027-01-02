// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_PIGEON_ROWS_H
#define TG_PIGEON_ROWS_H
#include <stdint.h>

/* PRW1: one NV12 row pair. Little endian. 520 Y + 520 Y + 520 UV.
 * No alignment assumptions: USB reads can start or end inside a record. */
enum { PR_WIDTH = 520, PR_MAX_H = 288, PR_HEADER = 16,
       PR_RECORD = PR_HEADER + 3 * PR_WIDTH };
/* Fletcher-16 over bytes 4..13 and the picture. Keep a truncated row
 * from consuming the start of the next header as valid picture data. */
static inline unsigned pr_check(const uint8_t *p) {
    unsigned a = 0, b = 0;
    for (unsigned i = 4; i < 14; i++) { a += p[i]; b += a; }
    for (unsigned i = PR_HEADER; i < PR_RECORD; i++) { a += p[i]; b += a; }
    return (b % 255u) * 256u + a % 255u;
}
/* Set the header after both luma rows and their shared UV row are ready. */
static inline void pr_pack(uint8_t *p, uint32_t field, unsigned y, unsigned h) {
    p[0] = 'P'; p[1] = 'R'; p[2] = 'W'; p[3] = '1';
    for (unsigned i = 0; i < 4; ++i) p[4+i] = field >> (8*i);
    p[8] = y; p[9] = y >> 8;
    p[10] = h; p[11] = h >> 8;
    p[12] = PR_WIDTH & 255; p[13] = PR_WIDTH >> 8;
    const unsigned check = pr_check(p);
    p[14] = check; p[15] = check >> 8;
}
typedef int (*pr_sink)(void *, const uint8_t *, unsigned);
typedef struct {
    uint32_t field, last_batch;
    unsigned batches, holes;
    uint32_t samples, repeated, lines, on_time, vertical, pairs;
    uint8_t locked;
    unsigned height, next, used, complete, discarded;
    unsigned repair, missing, repaired, repaired_pairs;
    uint8_t record[PR_RECORD];
    uint8_t nv12[PR_WIDTH * PR_MAX_H * 3 / 2];
} pr_receiver;
/* Callback sees a complete contiguous NV12 field until it returns. */
void pr_receive(pr_receiver *, const uint8_t *, unsigned, pr_sink, void *);

#ifdef CVBS_ROW_SINK
#ifndef CVBS_OUT_YUV
#error The row encoder requires CVBS_OUT_YUV
#endif
#include "../view/fm_cvbs_demod.h"
#include "../view/pigeon_repeat.h"
enum { PR_CHUNK = 2560 }; /* nine per 1.5 ms half, 18 per repeat period */
typedef struct {
    fm_cvbs_demod_t demod;
    pigeon_history_t hist;
    pr_sink sink;
    void *context;
    uint32_t first_field;
    unsigned pending, emitted, stale, skipped_run, first_y, first_h, failed;
    uint16_t src[PR_WIDTH];
    uint8_t packet[PR_RECORD], phase, ph[PR_CHUNK];
    int8_t steps[PR_CHUNK];
} pr_encoder;
void pr_init(pr_encoder *, int invert, pr_sink, void *);
int pr_feed(pr_encoder *, const int8_t *, unsigned);
int pr_flush(pr_encoder *);
void pr_gap(pr_encoder *, unsigned);
#endif
#endif
