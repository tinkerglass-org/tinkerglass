// SPDX-License-Identifier: AGPL-3.0-or-later
/* Compile on ARM64 with -Idevice/sdk. Substitute only the HAL, clock and plane acquisition. */
#include <assert.h>
#include "tg_contract.h"
#undef TG_RECEIVER_LAYOUT
#define TG_RECEIVER_LAYOUT 2
#include "../view/screen.c"
#include "../view/video.h"
#define TG_PIGEON_PHASE_NEON 1
#include "../view/pigeon_stream.h"

void quickkey_start(void) {}
void quickkey_stop(void) {}
static int fail_sync, fail_push, stall, count, closed;
static void *previous;
static void *frames[BUFS][16];
static uint8_t pixels[BUFS][1536 * 1080 * 3 / 2];

static int sync_frame(void *p, uint32_t flags) { return fail_sync ? -1 : 0; }
static int submit(void *d, int8_t plane, void *fb) {
    if (fail_push) return -1;
    int i = 0;
    while (i < BUFS && S.buf[i].fb != fb) ++i;
    assert(i < BUFS);
    const int x = (1440 - 64) * count / 124;
    for (int row = 0; row < 1080; row += 539) {
        uint8_t *p = S.buf[i].b.y + row * 1536;
        assert(p[x] == 235 && p[x + 63] == 235);
        assert(p[x + 64] == (row < 540 ? 48 : 112));
    }
    assert(S.buf[i].b.uv[0] == 128);
    if (previous && !stall) on_pop(NULL, 4, previous, NULL);
    ++count;
    previous = fb;
    return 0;
}
static int open_fake(int w, int h, int (*wait)(void)) {
    assert(w == 1440 && h == 1080);
    S.st = (screen_stats_t){0}; S.last = NULL; S.plane = 4;
    count = closed = 0; previous = NULL;
    H.mem_sync = sync_frame; H.push_frame = submit;
    for (int i = 0; i < BUFS; ++i)
        S.buf[i] = (buf_t){{pixels[i], pixels[i] + 1536 * 1080, 1536}, frames[i], FREE, 0};
    return 0;
}
#define screen_open open_fake
#define screen_close() (++closed)
#define usleep(t) ((void)0)
#include "../view/display_test.h"

int main(void) {
    char ack[] = "/tmp/g2-ack-XXXXXX";
    int fd = mkstemp(ack);
    assert(fd >= 0 && write(fd, "alpha=255\n", 10) == 10);
    assert(lease_ack(ack, 255) && !lease_ack(ack, 0));
    assert(ftruncate(fd, 8) == 0 && !lease_ack(ack, 255));
    close(fd); unlink(ack);
    volatile int stop = 0;
    assert(display_test(1440,1080,&stop) == 0 && closed == 1);
    assert(count == 125 && S.st.shown == 124 && !S.st.dropped);
    fail_push = 1;
    assert(display_test(1440,1080,&stop) && closed && !S.last && S.st.errors == 1 && !S.st.accepted);
    fail_push = 0; fail_sync = 1;
    assert(display_test(1440,1080,&stop) && closed && !S.last && S.st.sync_errors == 1 && !S.st.pushed);
    fail_sync = 0; stall = 1;
    assert(display_test(1440,1080,&stop) && closed && !S.st.shown && count == BUFS);
    assert(video_acquiring(1,0,999999) && !video_acquiring(1,0,1000000));
    assert(video_acquiring(0,0,1000000) && !video_acquiring(0,60,0));
    video_t v = {0};
    video_second_t q = {.fields=60,.clear=0,.noise=8,.syncs=260,.on_time=98};
    assert(!video_phase_next(&v,&q,0,0) && !video_phase_next(&v,&q,0,0));
    assert(!video_phase_next(&v,&q,0,1) && video_phase_next(&v,&q,0,1));
    q = (video_second_t){0};
    assert(video_phase_next(&v,&q,0,1) && !video_phase_next(&v,&q,0,1));
    int8_t raw[5120]; uint8_t out[5120];
    for (unsigned i=0;i<sizeof raw;i++) raw[i]=(int8_t)(i*149);
    for (unsigned n=0;n<=sizeof raw;n++) {
        uint8_t at=(uint8_t)n;
        const uint8_t end=pigeon_phase(at,raw,out,n);
        for (unsigned i=0;i<n;i++) { at=(uint8_t)(at+raw[i]); assert(out[i]==at); }
        assert(at==end);
    }
    puts("G2 mock display, acquisition, video recovery and phase conversion passed");
}
