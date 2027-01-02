// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_RECEIVER_LAYOUT
#include "../gen/tg_analog_contract.h"
#endif
#if TG_RECEIVER_LAYOUT == 2
#include "transport.h"
#include <string.h>

int pr_identify(pr_probe *q, const uint8_t *bytes, unsigned n) {
    if (q->kind) return q->kind;
    if (n > sizeof q->prefix - q->size) n = sizeof q->prefix - q->size;
    memcpy(q->prefix + q->size, bytes, n);
    q->size += n;
    while (q->at + PR_RECORD <= q->size) {
        const uint8_t *p = q->prefix + q->at;
        if (memcmp(p, "PRW1", 4) || !pr_geometry(p)) {
            q->at++;
            continue;
        }
        if (pr_u16(p+14) != pr_check(p)) {
            q->suspect = 1;
            q->at++;
            continue;
        }
        unsigned y = pr_u16(p+8);
        uint32_t field = pr_u32(p+4);
        if (q->valid && (field != q->field || y != q->y)) return q->kind = PR_ROWS;
        q->valid = 1;
        q->field = field;
        q->y = y;
        q->at += PR_RECORD;
    }
    if (q->size == sizeof q->prefix) q->kind = (q->valid || q->suspect) ? PR_BAD : PR_RAW;
    return q->kind;
}
#endif
