// SPDX-License-Identifier: AGPL-3.0-or-later
/* End every possible short record immediately before the next field.
 * The first good field after a cut must survive in its entirety. */
#include "../pigeon/transport.h"
#include <assert.h>
#include <string.h>

enum { HEIGHT = 240, PAIRS = HEIGHT / 2 };
static pr_receiver rx;
static uint8_t field[2][PAIRS][PR_RECORD];
static int delivered;

static void put16(uint8_t *p, unsigned value) {
    p[0] = value;
    p[1] = value >> 8;
}

static int picture(void *ctx, const uint8_t *pixels, unsigned n) {
    (void)ctx;
    assert(rx.field == 2 && n == PR_WIDTH * HEIGHT * 3 / 2);
    for (unsigned y = 0; y < HEIGHT; ++y) {
        const uint8_t *src = field[1][y/2] + PR_HEADER;
        assert(!memcmp(pixels + y*PR_WIDTH, src + (y%2)*PR_WIDTH, PR_WIDTH));
        if (!(y%2)) assert(!memcmp(pixels + (HEIGHT+y/2)*PR_WIDTH, src + 2*PR_WIDTH, PR_WIDTH));
    }
    ++delivered;
    return 0;
}

int main(void) {
    for (unsigned i = 0; i < 2; ++i) for (unsigned k = 0; k < PAIRS; ++k) {
        uint8_t *p = field[i][k];
        memcpy(p, "PRW1", 4);
        p[4] = i + 1;
        put16(p+8, k*2);
        put16(p+10, HEIGHT);
        put16(p+12, PR_WIDTH);
        memset(p+PR_HEADER, 1 + i*PAIRS + k, PR_RECORD-PR_HEADER);
        memcpy(p+90, "PRW1", 4); /* an invalid header inside real pixels */
        put16(p+14, pr_check(p));
    }
    for (unsigned cut = 1; cut < PR_RECORD; ++cut) {
        memset(&rx, 0, sizeof rx);
        delivered = 0;
        pr_receive(&rx, (const uint8_t *)field[0], sizeof field[0] - PR_RECORD + cut, picture, NULL);
        assert(!delivered);
        const uint8_t *p = (const uint8_t *)field[1];
        unsigned split = cut % (2 * PR_HEADER) + 1;
        pr_receive(&rx, p, split, picture, NULL);
        pr_receive(&rx, p + split, sizeof field[1] - split, picture, NULL);
        assert(delivered == 1 && rx.complete == 1 && !rx.next && !rx.used);
    }
}
