/* g2_analog_feed.c — LD_PRELOAD for test_disp: feeds NV12 analog frames to VIDEO0.
 *
 * Adapted from OpenG2 Doom's g2feed.c (MIT, OpenG2 project).
 * Uses test_disp to handle all display HAL setup (device-registration table,
 * device/display open, acquire_plane, blending_set, port_enable).
 * We intercept push_frame on the first call to capture the display state,
 * then start a feeder thread that reads NV12 frames from a named pipe.
 *
 * Build: aarch64-linux-android24-clang -O2 -fPIC -shared g2_analog_feed.c -o g2_analog_feed.so -ldl -lpthread
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <sys/stat.h>

#define FB_W       1920u
#define FB_H       1080u
#define FB_STRIDE  2048u                                /* 256-aligned */
#define FB_Y_SZ    (FB_STRIDE * FB_H)
#define FB_UV_SZ   (FB_STRIDE * (FB_H / 2))
#define FB_SIZE    (FB_Y_SZ + FB_UV_SZ)                 /* NV12: 3,145,728 bytes */
#define SYNC_CPU2DEV 0x17u
#define DESC_HANDLE_OFF 0x20

#define MAXH 16
static struct { void *handle; void *va; } g_map[MAXH];
static int g_map_n;

static void     *g_disp;
static int8_t    g_plane;
static void     *g_desc;
static void     *g_va;
static void     *g_handle;
static atomic_int g_started;

static int (*real_push)(void *, int8_t, void *);
static int (*real_mem_map)(void *, void **);
static int (*real_mem_sync)(void *, uint32_t);

static void *feeder(void *arg) {
    (void)arg;
    const char *pipe_path = getenv("G2_ANALOG_PIPE");
    if (!pipe_path) pipe_path = "/data/tinkerglass/run/analog/video.pipe";

    fprintf(stderr, "g2_analog_feed: feeder waiting for pipe %s\n", pipe_path);

    int fd = open(pipe_path, O_RDONLY);
    if (fd < 0) { perror("g2_analog_feed: open pipe"); return NULL; }

    fprintf(stderr, "g2_analog_feed: feeder connected, pushing %u bytes/frame to VIDEO0\n", FB_SIZE);

    uint8_t *buf = malloc(FB_SIZE);
    if (!buf) { close(fd); return NULL; }

    for (;;) {
        size_t total = 0;
        while (total < FB_SIZE) {
            ssize_t n = read(fd, buf + total, FB_SIZE - total);
            if (n <= 0) {
                fprintf(stderr, "g2_analog_feed: pipe closed (read %zd after %zu)\n", n, total);
                free(buf); close(fd); return NULL;
            }
            total += (size_t)n;
        }
        memcpy(g_va, buf, FB_SIZE);
        real_mem_sync(g_handle, SYNC_CPU2DEV);
        real_push(g_disp, g_plane, g_desc);
    }
}

int duss_hal_mem_map(void *handle, void **va) {
    if (!real_mem_map) {
        real_mem_map = dlsym(RTLD_NEXT, "duss_hal_mem_map");
        if (!real_mem_map) return -1;
    }
    int r = real_mem_map(handle, va);
    if (r == 0 && *va && g_map_n < MAXH) {
        g_map[g_map_n].handle = handle;
        g_map[g_map_n].va = *va;
        g_map_n++;
    }
    return r;
}

int duss_hal_display_push_frame(void *disp, int8_t plane, void *desc) {
    if (!real_push) {
        real_push = dlsym(RTLD_NEXT, "duss_hal_display_push_frame");
        if (!real_push) return -1;
    }
    if (!real_mem_sync) {
        real_mem_sync = dlsym(RTLD_NEXT, "duss_hal_mem_sync");
    }

    if (!atomic_exchange(&g_started, 1)) {
        g_disp = disp;
        g_plane = plane;
        g_desc = desc;

        void *handle;
        memcpy(&handle, (uint8_t *)desc + DESC_HANDLE_OFF, sizeof(void *));
        g_handle = handle;

        g_va = NULL;
        for (int i = 0; i < g_map_n; i++) {
            if (g_map[i].handle == handle) { g_va = g_map[i].va; break; }
        }
        if (!g_va) {
            fprintf(stderr, "g2_analog_feed: no VA for handle %p\n", handle);
            return real_push(disp, plane, desc);
        }

        fprintf(stderr, "g2_analog_feed: captured disp=%p plane=%d desc=%p handle=%p va=%p\n",
                disp, (int)plane, desc, handle, g_va);

        pthread_t t;
        pthread_create(&t, NULL, feeder, NULL);
        pthread_detach(t);
    }
    return 0;
}
