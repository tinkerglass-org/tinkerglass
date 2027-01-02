/* SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef PIGEON_REPEAT_H
#define PIGEON_REPEAT_H
#include <stdint.h>
#include <string.h>

/* Two 1.5 ms DMA halves at 15.36 MS/s. On G2 the old sender sometimes
 * returned most of the previous pair again. Compare FM steps, before phase
 * integration. USB short reads need not be aligned to a sample block. */
#define PIGEON_PAIR 46080u
typedef struct {
    int8_t data[PIGEON_PAIR];
    unsigned at, ready;
} pigeon_history_t;

/* Conservatively mark only blocks with at least 2048 bytes of exact,
 * nonconstant matches covering half or more of the block. 256-byte probes
 * keep the usual (different) case cheap. */
static inline int pigeon_repeated(pigeon_history_t *h, const int8_t *p, unsigned n) {
    unsigned matched = 0;
    int varied = 0;
    for (unsigned i = 0; i < n;) {
        unsigned len = n - i;
        if (len > 256) len = 256;
        if (len > PIGEON_PAIR - h->at) len = PIGEON_PAIR - h->at;
        int8_t *old = h->data + h->at;
        if (h->ready && len >= 128 && !memcmp(p + i, old, len)) {
            matched += len;
            if (!varied && memcmp(old, old + 1, len - 1)) varied = 1;
        }
        memcpy(old, p + i, len);
        h->at += len;
        if (h->at == PIGEON_PAIR) { h->at = 0; h->ready = 1; }
        i += len;
    }
    return varied && matched >= 2048 && matched * 2 >= n;
}
#endif
