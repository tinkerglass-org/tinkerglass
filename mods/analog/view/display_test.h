// SPDX-License-Identifier: AGPL-3.0-or-later
/* Optional bench run on the same NV12 plane as the viewer. Does not open the radio. */
#ifndef ANALOG_DISPLAY_TEST_H
#define ANALOG_DISPLAY_TEST_H
#include "screen.h"
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int no_plane_wait(void) { return 0; }

static int display_test(int w, int h, const volatile int *stop) {
    int ok = screen_open(w, h, no_plane_wait) == 0;
    screen_stats_t prev = {0};
    for (int second = 0; ok && second < 5; ++second) {
        for (int i = 0; i < 25 && !*stop; ++i) {
            screen_buf_t *b = screen_get();
            if (b) {
                const int frame = 25 * second + i;
                const int x = (w - 64) * frame / 124;
                memset(b->uv, 128, (size_t)b->stride * (h / 2));
                for (int y = 0; y < h; ++y) {
                    uint8_t *row = b->y + (size_t)b->stride * y;
                    memset(row, y < h / 2 ? 48 : 112, (size_t)b->stride);
                    memset(row + x, 235, 64);
                }
                if (screen_push(b)) { ok = 0; break; }
            }
            usleep(40000);
        }
        screen_stats_t st;
        screen_stats(&st);
        fprintf(stderr, "display-test window=%d accepted=%u recycled=%u inferred_drop=%u push_errors=%u sync_errors=%u\n",
                second + 1, st.accepted - prev.accepted, st.shown - prev.shown, st.dropped - prev.dropped,
                st.errors, st.sync_errors);
        if (*stop || st.sync_errors || st.errors || st.accepted == prev.accepted || st.shown == prev.shown) ok = 0;
        prev = st;
    }
    screen_close();
    fprintf(stderr, "display-test queue=%s visibility=unconfirmed\n", ok ? "active" : "failed");
    return ok ? 0 : 1;
}
#endif
