/* Minimal, bounded ISO-BMFF duration reader for the wallpaper source.
 * It reads box headers and mvhd only; media payloads are never copied into RAM.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_BACKGROUND_MP4_H
#define TG_BACKGROUND_MP4_H

#include <limits.h>
#include <stdint.h>
#include <stddef.h>
#include <sys/types.h>
#include <unistd.h>

static inline uint32_t bg_mp4_be32(const unsigned char *p)
{
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static inline uint64_t bg_mp4_be64(const unsigned char *p)
{
    return ((uint64_t)bg_mp4_be32(p) << 32) | bg_mp4_be32(p + 4);
}

static inline int bg_mp4_read_exact(int fd, void *dst, size_t n, uint64_t offset)
{
    unsigned char *p = (unsigned char *)dst;
    size_t done = 0;
    while (done < n) {
        ssize_t r = pread(fd, p + done, n - done, (off_t)(offset + done));
        if (r < 0) return -1;
        if (r == 0) return -1;
        done += (size_t)r;
    }
    return 0;
}

static inline int bg_mp4_box(int fd, uint64_t at, uint64_t end,
                             uint32_t *type, uint64_t *size, uint64_t *header)
{
    unsigned char h[16];
    uint64_t n;
    if (at > end || end - at < 8 || bg_mp4_read_exact(fd, h, 8, at) < 0) return -1;
    n = bg_mp4_be32(h);
    *type = bg_mp4_be32(h + 4);
    *header = 8;
    if (n == 1) {
        if (end - at < 16 || bg_mp4_read_exact(fd, h + 8, 8, at + 8) < 0) return -1;
        n = bg_mp4_be64(h + 8);
        *header = 16;
    } else if (n == 0) {
        n = end - at;
    }
    if (n < *header || n > end - at) return -1;
    *size = n;
    return 0;
}

/* Returns 0 on success and -1 for unsupported/corrupt metadata. Duration is ms. */
static inline int bg_mp4_duration_ms(int fd, uint64_t file_size, uint64_t *duration_ms)
{
    const uint32_t ftyp = 0x66747970U, moov = 0x6d6f6f76U, mvhd = 0x6d766864U;
    uint64_t pos = 0;
    int have_ftyp = 0;
    unsigned int boxes = 0;
    if (!duration_ms || file_size < 24) return -1;
    *duration_ms = 0;

    while (pos <= file_size && file_size - pos >= 8 && boxes++ < 4096U) {
        uint32_t type;
        uint64_t size, header;
        if (bg_mp4_box(fd, pos, file_size, &type, &size, &header) < 0) return -1;
        if (type == ftyp && pos == 0) have_ftyp = 1;
        if (type == moov) {
            uint64_t child = pos + header;
            const uint64_t end = pos + size;
            unsigned int children = 0;
            while (child <= end && end - child >= 8 && children++ < 4096U) {
                uint32_t child_type;
                uint64_t child_size, child_header;
                if (bg_mp4_box(fd, child, end, &child_type, &child_size, &child_header) < 0) return -1;
                if (child_type == mvhd) {
                    unsigned char h[40] = {0};
                    uint64_t timescale, ticks, ms;
                    unsigned int version;
                    if (child_size < 12 || bg_mp4_read_exact(fd, h, 12, child) < 0) return -1;
                    version = h[8];
                    if (version == 0) {
                        if (child_size < 28 || bg_mp4_read_exact(fd, h, 28, child) < 0) return -1;
                        timescale = bg_mp4_be32(h + 20);
                        ticks = bg_mp4_be32(h + 24);
                    } else if (version == 1) {
                        if (child_size < 40 || bg_mp4_read_exact(fd, h, 40, child) < 0) return -1;
                        timescale = bg_mp4_be32(h + 28);
                        ticks = bg_mp4_be64(h + 32);
                    } else {
                        return -1;
                    }
                    if (!timescale || !ticks) return -1;
                    if (ticks / timescale > (uint64_t)INT_MAX / 1000U) return -1;
                    ms = (ticks / timescale) * 1000U + ((ticks % timescale) * 1000U) / timescale;
                    if (!ms || ms > (uint64_t)INT_MAX) return -1;
                    if (!have_ftyp) return -1;
                    *duration_ms = ms;
                    return 0;
                }
                child += child_size;
            }
            return -1;
        }
        pos += size;
    }
    return -1;
}

#endif
