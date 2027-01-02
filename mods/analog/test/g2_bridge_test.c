// SPDX-License-Identifier: AGPL-3.0-or-later
#include <assert.h>
#include "../view/screen.c"

#if TG_RECEIVER_LAYOUT != 2
#error "G2 test requires the Pigeon build"
#endif

static int active;
static int swipes;
void quickkey_swipe(void) { assert(active); swipes++; }
void quickkey_start(void) { assert(!active); active = 1; }
void quickkey_stop(void) { assert(active); active = 0; }

static int mapped(const void *p) { return p != NULL; }

int main(void) {
    uint8_t desc[0x330] = {0}, obj[0x30] = {0};
    uint8_t *memory = obj;
    uint32_t a, b, *surfaces[] = { &a, &b };
    memcpy(desc + 0x228, &surfaces[0], sizeof(void *));
    assert(vb_gui_pixels(desc, surfaces, 2, 0, mapped) == &a);
    memcpy(desc + 0x20, &memory, sizeof memory);
    memcpy(obj + 0x28, &surfaces[1], sizeof(void *));
    assert(vb_gui_pixels(desc, surfaces, 2, 0, mapped) == &b);
    assert(!vb_gui_pixels(desc, surfaces, 2, 1, mapped));
    memset(desc + 0x228, 0, sizeof(void *));
    assert(vb_gui_pixels(desc, surfaces, 2, 0, mapped) == &b);
    assert(!vb_gui_pixels(desc, surfaces, 1, 0, mapped));
    assert(setenv("TG_RUN_ROOT", ".", 1) == 0);
    assert(mkdir("display", 0700) == 0);
    int ack = open(TG_FILE_GUI_HIDDEN, O_CREAT | O_WRONLY, 0600);
    assert(ack >= 0);
    close(ack);
    // Even when the bridge fails after obtaining the screen, give it back.
    assert(screen_open(7, 2, NULL) < 0);
    assert(!active && access(TG_FILE_GUI_HIDE, F_OK) < 0);
    assert(screen_open(2, 2, NULL) == 0 && active);
    const char *path = "display/video_feed";
    int fd = open(path, O_RDWR);
    struct stat st;
    assert(fd >= 0 && !fstat(fd, &st));
    vb_header_t *h = mmap(NULL, st.st_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    assert(h != MAP_FAILED && vb_valid(h, st.st_size, 1080));
    assert(!vb_valid(h, st.st_size - 1, 1080));
    assert(h->width == 2 && h->stride == 64 && !atomic_load(&h->seq));
    for (unsigned n = 1; n <= 100; n++) {
        if (n == 10) atomic_store(&h->quick, 1);
        screen_buf_t *b = screen_get();
        assert(b && b->stride == 64);
        b->y[0] = b->y[65] = 16;
        b->y[1] = b->y[64] = 235;
        b->uv[0] = b->uv[1] = 128;
        assert(!screen_push(b));
        assert(swipes == (n >= 10));
        assert(atomic_load(&h->seq) == n && atomic_load(&h->write_idx) == n % VB_FRAMES);
        uint8_t *src = (uint8_t *)h + vb_frame_offset(h, n);
        uint32_t pixels[4], out[16];
        vb_convert_nv12_argb(src, h->stride, h->height, 2, 2, pixels, 2);
        vb_scale_nn_argb(out, 4, 4, pixels, 2, 2);
        assert(out[0] == 0xff000000u && out[15] == out[0]);
        assert(out[3] == 0xfffefefeu && out[12] == out[3]);
        uint32_t *surfaces[] = { pixels, out };
        assert(vb_surface_ok(out, surfaces, 2, 0));
        assert(!vb_surface_ok(out, surfaces, 2, 1));
        assert(!vb_surface_ok(out + 1, surfaces, 2, 0));
        assert(!vb_surface_ok(out, surfaces, 1, 0));
    }
    assert(vb_current(path, &st));
    uint32_t held;
    assert(vb_pin(h, &held) && held == 100 % VB_FRAMES);
    for (unsigned n = 0; n < 12; n++) {
        screen_buf_t *next = screen_get();
        assert(next && next->y != S.vb_bufs[held]);
        next->y[0] = 99;
        assert(!screen_push(next));
        assert(atomic_load(&h->write_idx) != held && S.vb_bufs[held][0] == 16);
    }
    vb_unpin(h);
    assert(!atomic_load(&h->reading));
    screen_close();
    assert(atomic_load(&h->stop) && !active && access(path, F_OK) < 0);
    assert(!screen_open(720, 480, NULL));
    assert(!vb_current(path, &st) && h->width == 2 && atomic_load(&h->seq) == 112);
    assert(!munmap(h, st.st_size));
    close(fd);
    screen_close();
    assert(!active && access(path, F_OK) < 0 && access(TG_FILE_GUI_HIDE, F_OK) < 0);
    return 0;
}
