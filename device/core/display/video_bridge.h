// SPDX-License-Identifier: AGPL-3.0-or-later
/* video_bridge.h — shared-memory NV12 video feed between a producer (analog_view)
 * and core.display's bridge thread (inside dji_glasses).
 *
 * The producer creates the feed file, mmaps it, writes NV12 frames into the ring
 * and bumps seq.  The consumer (display.c) mmaps the same file, watches seq, and
 * pushes new frames via the duss HAL handle it already owns. G2 uses the
 * foreground GUI surface because the idle wallpaper covers VIDEO0.
 *
 * Layout:  [header 4096 bytes] [frame 0] [frame 1] … [frame N-1]
 * Each frame = w * h * 3/2 (NV12).
 */
#ifndef TG_VIDEO_BRIDGE_H
#define TG_VIDEO_BRIDGE_H

#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include <sys/stat.h>
#include <stdatomic.h>

#define VB_MAGIC   0x56423031   /* "VB01" */
#define VB_FRAMES  3
#define VB_HDR_SZ  4096
#define VB_G2_PATH TG_PATH_RAM_TMP "/tg-analog-video.shm"

typedef struct {
    uint32_t magic;
    uint32_t version;           /* 1 */
    uint32_t width;
    uint32_t height;
    uint32_t stride;            /* Y row stride (>= width, aligned to 64) */
    uint32_t nframes;           /* ring size (VB_FRAMES) */
    _Atomic uint32_t seq;       /* producer bumps after writing; 0 = no frame yet */
    _Atomic uint32_t write_idx; /* ring index the producer just wrote */
    _Atomic uint32_t stop;      /* consumer sets 1 to tell producer to exit */
    uint32_t frame_bytes;       /* stride * height * 3 / 2 */
    int32_t  center_x;         /* panel offset for centering */
    int32_t  center_y;
    _Atomic uint32_t reading;   /* G2 consumer's slot + 1, zero when idle */
    _Atomic uint32_t quick;     /* swipe up over the live feed, consumed once by the producer */
    uint8_t  _pad[VB_HDR_SZ - 56];
} vb_header_t;

_Static_assert(sizeof(vb_header_t) == VB_HDR_SZ, "header must be exactly VB_HDR_SZ");

/* Single producer, single consumer. The producer never edits the published
 * slot. Pin it, then check that publication didn't change during the claim.
 * A slow conversion may span several publications on the other two slots. */
static inline int vb_pin(vb_header_t *h, uint32_t *idx) {
    *idx = atomic_load(&h->write_idx);
    if (*idx >= h->nframes) return 0;
    atomic_store(&h->reading, *idx + 1);
    if (*idx == atomic_load(&h->write_idx)) return 1;
    atomic_store(&h->reading, 0);
    return 0;
}

static inline void vb_unpin(vb_header_t *h) {
    atomic_store(&h->reading, 0);
}

static inline uint32_t vb_frame_offset(const vb_header_t *h, uint32_t idx) {
    return VB_HDR_SZ + (idx % h->nframes) * h->frame_bytes;
}

static inline uint32_t vb_total_size(uint32_t w, uint32_t h, uint32_t stride) {
    (void)w;
    uint32_t fb = stride * h * 3 / 2;
    return VB_HDR_SZ + VB_FRAMES * fb;
}

static inline int vb_current(const char *path, const struct stat *opened) {
    struct stat now;
    return !stat(path, &now) && opened->st_dev == now.st_dev && opened->st_ino == now.st_ino;
}

static inline int vb_valid(const vb_header_t *h, size_t size, uint32_t max_h) {
    if (size < VB_HDR_SZ || h->magic != VB_MAGIC || h->version != 1 ||
        !h->nframes || h->nframes > 16 || !h->height || h->height > max_h ||
        !h->width || h->width > h->stride || h->stride > 8192 ||
        ((h->width | h->height | h->stride) & 1u)) return 0;
    uint64_t bytes = (uint64_t)h->stride * h->height * 3 / 2;
    return h->frame_bytes == bytes && size >= VB_HDR_SZ + h->nframes * bytes;
}

/* A G2 popup owns the display. Otherwise only the exact pixel base of the
 * selected descriptor may be written, even if several dmabufs have this size. */
static inline int vb_surface_ok(const uint32_t *pixels, uint32_t *const *surfaces, int count, int popup) {
    if (!pixels || popup) return 0;
    for (int i = 0; i < count; ++i) if (surfaces[i] == pixels) return 1;
    return 0;
}

/* Build 39158 uses either a memory object or a descriptor-local pixel
 * pointer. Only return an exact base that was mapped as a full GUI surface. */
static inline uint32_t *vb_gui_pixels(const void *desc, uint32_t *const *surfaces, int count,
                                      int popup, int (*mapped)(const void *)) {
    if (!desc || popup || count <= 0) return NULL;
    const uint8_t *d = desc;
    const uint8_t *obj = NULL;
    uint32_t *pixels = NULL;
    if (!mapped(d) || !mapped(d + 0x20 + sizeof obj - 1)) return NULL;
    memcpy(&obj, d + 0x20, sizeof obj);
    if ((uintptr_t)obj >= 4096 && (uintptr_t)obj <= UINTPTR_MAX - 0x30 &&
        mapped(obj + 0x28) && mapped(obj + 0x28 + sizeof pixels - 1)) {
        memcpy(&pixels, obj + 0x28, sizeof pixels);
        if (vb_surface_ok(pixels, surfaces, count, popup)) return pixels;
    }
    if (!mapped(d + 0x228) || !mapped(d + 0x228 + sizeof pixels - 1)) return NULL;
    memcpy(&pixels, d + 0x228, sizeof pixels);
    return vb_surface_ok(pixels, surfaces, count, popup) ? pixels : NULL;
}

static inline void vb_convert_nv12_argb(uint8_t *src, uint32_t src_stride, uint32_t src_h,
                                  uint32_t src_w, uint32_t dst_h,
                                  uint32_t *dst, uint32_t argb_row) {
    uint8_t *src_uv = src + src_stride * src_h;
    for (uint32_t row = 0; row < dst_h; row++) {
        uint8_t *y_row = src + row * src_stride;
        uint8_t *uv_row = src_uv + (row >> 1) * src_stride;
        uint32_t *d = dst + row * argb_row;
        for (uint32_t col = 0; col < src_w; col++) {
            int Y = (int)y_row[col] - 16;
            int U = (int)uv_row[(col & ~1u)] - 128;
            int V = (int)uv_row[(col & ~1u) + 1] - 128;
            int R = (1192 * Y + 1634 * V) >> 10;
            int G = (1192 * Y - 833 * V - 400 * U) >> 10;
            int B = (1192 * Y + 2066 * U) >> 10;
            if (R < 0) R = 0; else if (R > 255) R = 255;
            if (G < 0) G = 0; else if (G > 255) G = 255;
            if (B < 0) B = 0; else if (B > 255) B = 255;
            d[col] = 0xFF000000u | ((uint32_t)R << 16) | ((uint32_t)G << 8) | (uint32_t)B;
        }
    }
}

static inline void vb_scale_nn_argb(uint32_t *dst, uint32_t dw, uint32_t dh,
                              const uint32_t *src, uint32_t sw, uint32_t sh) {
    for (uint32_t y = 0; y < dh; y++) {
        uint32_t sy = y * sh / dh;
        const uint32_t *srow = src + (size_t)sy * sw;
        uint32_t *drow = dst + (size_t)y * dw;
        for (uint32_t x = 0; x < dw; x++) {
            drow[x] = srow[x * sw / dw] | 0xFF000000u;
        }
    }
}

#endif
