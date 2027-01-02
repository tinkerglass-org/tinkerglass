// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_G2_SWIPE_H
#define TG_G2_SWIPE_H
#ifndef TG_G2_TEST_INPUT
#include <linux/input.h>
#endif
#include <stddef.h>
#include <stdlib.h>

/* Cyttsp5 type B events can be split across read calls. Linux omits
 * unchanged coordinates, so keep each slot's last position on release. */
typedef struct {
    unsigned contacts;
    int slot, first, start_x, start_y, started, blocked, lost;
    struct { int x, y, known_x, known_y; } pos[32];
} g2_swipe;

enum { G2_SWIPE_LEFT = 1, G2_SWIPE_UP = 2 };
static inline int g2_swipe_action(g2_swipe *s, const struct input_event *events, size_t count) {
    int trigger = 0;
    for (size_t i = 0; i < count; ++i) {
        const struct input_event *e = events + i;
        if (e->type == EV_SYN && e->code == SYN_DROPPED) {
            *s = (g2_swipe){ .lost = 1 };
        } else if (s->lost) {
            if (e->type == EV_SYN && e->code == SYN_REPORT) s->lost = 0;
        } else if (e->type == EV_ABS) {
            if (e->code == ABS_MT_SLOT) s->slot = e->value;
            if ((unsigned)s->slot >= 32) continue;
            unsigned bit = 1u << s->slot;
            if (e->code == ABS_MT_TRACKING_ID) {
                if (e->value < 0) s->contacts &= ~bit;
                else {
                    if (!s->contacts) {
                        s->first = s->slot;
                        s->started = s->blocked = 0;
                    } else s->blocked = 1;
                    s->contacts |= bit;
                }
            }
            if (e->code == ABS_MT_POSITION_X) {
                s->pos[s->slot].x = e->value;
                s->pos[s->slot].known_x = 1;
            }
            if (e->code == ABS_MT_POSITION_Y) {
                s->pos[s->slot].y = e->value;
                s->pos[s->slot].known_y = 1;
            }
        } else if (e->type == EV_SYN && e->code == SYN_REPORT && s->contacts &&
                   !s->blocked && s->pos[s->first].known_x) {
            int x = s->pos[s->first].x, y = s->pos[s->first].y;
            if (!s->started) {
                s->start_x = x;
                s->start_y = y;
                s->started = 1;
            }
            int dx = s->start_x - x, dy = s->start_y - y;
            int left = dx >= 220 && dx > 2 * abs(dy);
            int up = s->pos[s->first].known_y && dy >= 220 && dy > 2 * abs(dx);
            if (left || up) {
                if (!trigger) trigger = left ? G2_SWIPE_LEFT : G2_SWIPE_UP;
                s->blocked = 1;
            }
        }
    }
    return trigger;
}

static inline int g2_swipe_left(g2_swipe *s, const struct input_event *events, size_t count) {
    return g2_swipe_action(s, events, count) == G2_SWIPE_LEFT;
}

/* The disconnected home screen focuses the background. Let stock drawers
 * keep their navigation unless analog owns the picture. */
static inline int g2_console_allowed(int enabled, int popup, int drawer, int picture) {
    return enabled && !popup && (!drawer || picture);
}
#endif
