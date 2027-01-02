/* headband — antenna diversity tracker for headband antennas. */
#ifndef ANALOG_HEADBAND_H
#define ANALOG_HEADBAND_H

#include <stdint.h>

typedef struct {
    uint32_t looked;
    uint32_t used;
    int      gain;
    uint32_t changes;
    double   looks_per_s;
} hb_report_t;

static inline hb_report_t hb_report(uint32_t w1, uint32_t w2) {
    hb_report_t r = {0};
    r.looked  = w1 >> 16;
    r.used    = w1 & 0xffff;
    r.gain    = (int16_t)(w2 & 0xffff);
    r.changes = w2 >> 16;
    return r;
}

#endif
