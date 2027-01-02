/*
 * g2_gesture.h — touch gesture decoder for DJI Goggles 2's cyttsp5_mt surface.
 * Translates swipes and taps into TG_UI navigation keys.
 *
 * Header-only so a host test can drive it. SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_G2_GESTURE_H
#define TG_G2_GESTURE_H

#ifndef TG_G2_TEST_INPUT
#include <linux/input.h>
#endif
#include <time.h>
#include "tg_ui.h"

/* cyttsp5_mt coordinate space: 1320x1320 */
#define G2G_SWIPE_THRESHOLD  60   /* px: smaller = more sensitive (1320x1320 surface) */
#define G2G_TAP_MAX_MOVE     40   /* px: max travel to still count as a tap */
#define G2G_LONG_PRESS_MS   350   /* ms: hold without moving = BACK */

typedef struct {
    int x, y;              /* current position */
    int down_x, down_y;    /* position at touch down */
    int down;              /* finger is on the surface */
    int fresh;             /* 1 = just went down, haven't set down_x/y from real position yet */
    int slot;              /* current MT slot */
    int64_t down_ms;       /* timestamp of touch down (mono ms) */
    int moved;             /* exceeded tap threshold */
    int emitted;           /* already emitted a swipe for this gesture (don't double-fire) */
    int multi, released;
    int primary, lost;
    unsigned contacts;
    struct { int x, y; } pos[32]; /* unchanged axes may be omitted on subsequent touches */
} g2_gesture;

static inline void g2g_reset(g2_gesture *g) {
    *g = (g2_gesture){ 0 };
}

static inline int64_t g2g_mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static inline int g2g_direction(int dx, int dy) {
    int ax = dx < 0 ? -dx : dx;
    int ay = dy < 0 ? -dy : dy;
    if (ax < G2G_SWIPE_THRESHOLD && ay < G2G_SWIPE_THRESHOLD)
        return TG_UI_NONE;
    if (ax > ay)
        return dx > 0 ? TG_UI_RIGHT : TG_UI_LEFT;
    else
        return dy > 0 ? TG_UI_DOWN : TG_UI_UP;
}

/*
 * Swipes emit on motion. Taps and two-finger Back emit on final release.
 */
static inline int g2g_feed(g2_gesture *g, const struct input_event *e) {
    if (e->type == EV_SYN && e->code == SYN_DROPPED) {
        g2g_reset(g);
        g->lost = 1;
    }
    if (g->lost) {
        if (e->type == EV_SYN && e->code == SYN_REPORT) g->lost = 0;
        return TG_UI_NONE;
    }
    if (e->type == EV_ABS) {
        if (e->code == ABS_MT_SLOT) g->slot = e->value;
        if ((unsigned)g->slot >= 32) return TG_UI_NONE;
        unsigned bit = 1u << g->slot;
        if (e->code == ABS_MT_POSITION_X) g->pos[g->slot].x = e->value;
        if (e->code == ABS_MT_POSITION_Y) g->pos[g->slot].y = e->value;
        if (e->code == ABS_MT_TRACKING_ID) {
            if (e->value >= 0) {
                if (!g->contacts) {
                    g->primary = g->slot;
                    g->down = g->fresh = 1;
                    g->down_ms = g2g_mono_ms();
                    g->moved = g->emitted = g->released = g->multi = 0;
                } else if (!(g->contacts & bit)) g->multi = 1;
                g->contacts |= bit;
            } else if (g->contacts & bit) {
                g->contacts &= ~bit;
                if (!g->contacts) {
                    g->down = 0;
                    g->released = 1;
                }
            }
        }
        return TG_UI_NONE;
    }

    if (e->type != EV_SYN || e->code != SYN_REPORT)
        return TG_UI_NONE;

    if (g->multi) {
        if (g->contacts) return TG_UI_NONE;
        g->multi = g->released = g->fresh = 0;
        return g->emitted ? TG_UI_NONE : TG_UI_BACK;
    }
    if (!g->down && !g->released) return TG_UI_NONE;
    g->released = 0;

    g->x = g->pos[g->primary].x;
    g->y = g->pos[g->primary].y;
    /* latch down_x/y on the first SYN after finger-down (x/y are now valid) */
    if (g->fresh) {
        g->down_x = g->x;
        g->down_y = g->y;
        g->fresh = 0;
    }

    int dx = g->x - g->down_x;
    int dy = g->y - g->down_y;
    int ax = dx < 0 ? -dx : dx;
    int ay = dy < 0 ? -dy : dy;
    if (ax > G2G_TAP_MAX_MOVE || ay > G2G_TAP_MAX_MOVE)
        g->moved = 1;

    /* still touching */
    if (g->down) {
        /* emit swipe immediately while finger is still down (responsive scroll) */
        if (!g->emitted) {
            int dir = g2g_direction(dx, dy);
            if (dir != TG_UI_NONE) {
                g->emitted = 1;
                return dir;
            }
        }
        return TG_UI_NONE;
    }

    /* finger just lifted */
    int64_t held = g2g_mono_ms() - g->down_ms;

    /* long press without moving = BACK */
    if (held >= G2G_LONG_PRESS_MS && !g->moved)
        return TG_UI_BACK;

    /* if we already emitted a swipe, don't also emit a tap on lift */
    if (g->emitted)
        return TG_UI_NONE;

    /* swipe on lift (finger moved far but we didn't emit yet) */
    int dir = g2g_direction(dx, dy);
    if (dir != TG_UI_NONE)
        return dir;

    /* short tap = OK (select) */
    if (!g->moved && held < G2G_LONG_PRESS_MS)
        return TG_UI_OK;

    return TG_UI_NONE;
}

/*
 * Check for long-press BACK while the finger is still down.
 * Call from the poll loop when a timeout fires. Returns TG_UI_BACK
 * if held long enough without moving, else TG_UI_NONE.
 */
static inline int g2g_check_hold(g2_gesture *g) {
    if (!g->down || g->moved || g->multi || g->emitted) return TG_UI_NONE;
    if (g2g_mono_ms() - g->down_ms >= G2G_LONG_PRESS_MS)
        return TG_UI_BACK;
    return TG_UI_NONE;
}

#endif
