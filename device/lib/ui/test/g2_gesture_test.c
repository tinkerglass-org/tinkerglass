// SPDX-License-Identifier: AGPL-3.0-or-later
/* Exercise the touch state machine on macOS and Linux without an evdev device. */
#include <assert.h>
#include "g2_input.h"
#include "../g2_gesture.h"

static g2_gesture state;
static int event(int type, int code, int value) {
    struct input_event ev = { .type = type, .code = code, .value = value };
    return g2g_feed(&state, &ev);
}
static void contact(int slot, int id) {
    event(EV_ABS, ABS_MT_SLOT, slot);
    event(EV_ABS, ABS_MT_TRACKING_ID, id);
}
static int report(void) { return event(EV_SYN, SYN_REPORT, 0); }

#include "../../../core/display/g2_swipe.h"
#define ABS(c,v) { .type = EV_ABS, .code = ABS_MT_##c, .value = v }
#define SYNC { .type = EV_SYN, .code = SYN_REPORT }

static void check_console_swipe(void) {
    struct input_event ev[] = {
        ABS(SLOT,3), ABS(TRACKING_ID,17), ABS(POSITION_X,940), ABS(POSITION_Y,720), SYNC,
        ABS(POSITION_X,721), SYNC, ABS(POSITION_X,720), SYNC,
        ABS(POSITION_X,250), SYNC, ABS(TRACKING_ID,-1), SYNC
    };
    size_t n = sizeof ev / sizeof *ev;
    for (size_t split = 0; split <= n; ++split) {
        g2_swipe s = {0};
        int hits = g2_swipe_left(&s, ev, split);
        hits += g2_swipe_left(&s, ev + split, n - split);
        assert(hits == 1);
        assert(!s.contacts);
    }
    g2_swipe s = {0};
    assert(!g2_swipe_left(&s, ev, 7)); // just below threshold
    struct input_event second[] = { ABS(SLOT,1), ABS(TRACKING_ID,18), ABS(SLOT,3), SYNC };
    assert(!g2_swipe_left(&s, second, 4));
    assert(!g2_swipe_left(&s, ev+7, n-7)); // two fingers never open the console
    s = (g2_swipe){0};
    struct input_event drop = { .type=EV_SYN, .code=SYN_DROPPED };
    assert(!g2_swipe_left(&s, &drop, 1));
    assert(!g2_swipe_left(&s, ev, n));
    assert(g2_swipe_left(&s, ev, n));
    assert(!g2_swipe_left(&s, ev, 5));
    struct input_event diag[] = { ABS(POSITION_Y,1200), ABS(POSITION_X,300), SYNC };
    assert(!g2_swipe_left(&s, diag, 3));
    assert(g2_console_allowed(1,0,0,0));
    assert(g2_console_allowed(1,0,1,1));
    assert(!g2_console_allowed(1,0,1,0));
    assert(!g2_console_allowed(1,1,0,1));
    assert(!g2_console_allowed(0,0,0,1));
    struct input_event up[] = {
        ABS(SLOT,1), ABS(TRACKING_ID,4), ABS(POSITION_X,430), ABS(POSITION_Y,1050), SYNC,
        ABS(POSITION_Y,831), SYNC, ABS(POSITION_Y,830), SYNC,
        ABS(POSITION_Y,430), SYNC, ABS(TRACKING_ID,-1), SYNC
    };
    size_t count = sizeof up / sizeof *up;
    for (size_t i = 0; i <= count; ++i) {
        g2_swipe u = {0};
        int first = g2_swipe_action(&u, up, i);
        int next = g2_swipe_action(&u, up+i, count-i);
        assert((first == G2_SWIPE_UP && !next) || (!first && next == G2_SWIPE_UP));
        assert(!u.contacts);
    }
    g2_swipe u = {0};
    assert(!g2_swipe_left(&u, up, count));
    assert(!g2_swipe_action(&u, up, 7));
    struct input_event multi[] = { ABS(SLOT,2), ABS(TRACKING_ID,7), ABS(SLOT,1), SYNC };
    assert(!g2_swipe_action(&u, multi, 4));
    assert(!g2_swipe_action(&u, up+7, count-7));
}

int main(void) {
    check_console_swipe();
    for (int first = 0; first < 2; first++) {
        for (int split = 0; split < 2; split++) {
            g2g_reset(&state);
            assert(report() == TG_UI_NONE);
            contact(0, 17);
            assert(report() == TG_UI_NONE);
            contact(1, 18);
            assert(report() == TG_UI_NONE);
            contact(first, -1);
            if (split) assert(report() == TG_UI_NONE);
            contact(1 - first, -1);
            assert(report() == TG_UI_BACK);
            assert(report() == TG_UI_NONE);
        }
    }
    contact(0, 19);
    assert(report() == TG_UI_NONE);
    contact(0, -1);
    assert(report() == TG_UI_OK);
    assert(report() == TG_UI_NONE);
    contact(0, 20);
    event(EV_ABS, ABS_MT_POSITION_X, 850);
    assert(report() == TG_UI_NONE);
    event(EV_ABS, ABS_MT_POSITION_X, 350);
    assert(report() == TG_UI_LEFT);
    contact(0, -1);
    assert(report() == TG_UI_NONE);
    contact(0, 21);
    event(EV_SYN, SYN_DROPPED, 0);
    contact(0, -1);
    assert(report() == TG_UI_NONE);
    contact(4, 22);
    event(EV_ABS, ABS_MT_POSITION_Y, 600);
    assert(report() == TG_UI_NONE);
    event(EV_ABS, ABS_MT_POSITION_Y, 200);
    assert(report() == TG_UI_UP);
    contact(1, 23);
    contact(4, -1);
    contact(1, -1);
    assert(report() == TG_UI_NONE); /* a swipe cannot also go Back */
    contact(4, 24);
    assert(report() == TG_UI_NONE);
    state.down_ms -= 500;
    contact(4, -1);
    assert(report() == TG_UI_BACK);
    event(EV_SYN, SYN_DROPPED, 0);
    contact(1, 25);
    assert(report() == TG_UI_NONE);
    contact(1, -1);
    assert(report() == TG_UI_NONE);
    return 0;
}
