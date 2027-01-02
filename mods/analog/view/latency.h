/* latency — field-to-glass latency tracker. */
#ifndef ANALOG_LATENCY_H
#define ANALOG_LATENCY_H

#include <stdio.h>
#include <stdint.h>

typedef struct {
    int64_t sum_us;
    int     count;
    int     min_us;
    int     max_us;
} latency_t;

static inline void latency_add(latency_t *l, int64_t on_air, int64_t handed, int64_t displayed, int width) {
    (void)width;
    const int64_t us = displayed - on_air;
    if (us <= 0) return;
    l->sum_us += us;
    l->count++;
    if (l->count == 1 || (int)us < l->min_us) l->min_us = (int)us;
    if ((int)us > l->max_us) l->max_us = (int)us;
    (void)handed;
}

static inline void latency_text(const latency_t *l, char *buf, int sz) {
    if (l->count > 0) {
        const int avg = (int)(l->sum_us / l->count / 1000);
        snprintf(buf, (unsigned)sz, "%d ms", avg);
    } else {
        snprintf(buf, (unsigned)sz, "—");
    }
}

#endif
