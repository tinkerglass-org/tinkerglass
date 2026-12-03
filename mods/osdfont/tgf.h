/*
 * tgf — the font file of the osdfont mod (".tgf", tinkerglass font), its checks and the pixel
 * preparation. Header-only and without I/O so a host test can drive it (test/driver.c).
 *
 * File layout, all numbers little-endian:
 *   offset  size  field
 *        0     4  magic "TGF1"
 *        4     2  width in pixels   (the slot's: 576 for font_hd, 704 for font_auto)
 *        6     2  height in pixels  (540 / 660)
 *        8     2  columns, 16
 *       10     2  rows, 10
 *       12     4  flags: bit 0 = the pixels are premultiplied by alpha; other bits must be 0
 *       16   w*h*4  pixels, top row first, 4 bytes each in the order B, G, R, A (alpha 0..255)
 * The file is exactly 16 + w*h*4 bytes. The sheet is a 16x10 grid of cells, 36x54 px for HD and
 * 44x66 px for Auto; the glyph of Betaflight character code n (0x00..0x9F) is the cell at
 * column n & 15, row n >> 4.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef OSDFONT_TGF_H
#define OSDFONT_TGF_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define TGF_HEADER 16
#define TGF_COLS 16
#define TGF_ROWS 10
#define TGF_FLAG_PREMULTIPLIED 1u

/* Whether Embedded Wizard's RGBA bitmaps hold premultiplied alpha: yes on 01.00.1600 (its
 * software blend is dst = src + dst*(256 - srcA)/256, so B, G, R <= A and A = 0 means all zero;
 * inferred from how the renderer blends, not yet seen on screen with a partly transparent pixel).
 * The only place that decides it. */
#ifndef TGF_EW_PREMULTIPLIED
#define TGF_EW_PREMULTIPLIED 1
#endif

/* The fonts this mod replaces: the UI's font resource, the data slot's file, the sheet size.
 * Index 0 is Auto, 1 is HD, as everywhere in osdfont.c. */
static const struct { const char *desc, *file; int w, h; } TGF_SLOTS[] = {
    { "MxDisplayPortBFAutoFont", "font_auto.tgf", 704, 660 },
    { "MxDisplayPortBFHDFont", "font_hd.tgf", 576, 540 },
};
#define TGF_SLOT_COUNT ((int)(sizeof TGF_SLOTS / sizeof TGF_SLOTS[0]))

enum {
    TGF_OK = 0,
    TGF_E_SHORT,     /* fewer than 16 header bytes */
    TGF_E_MAGIC,     /* not "TGF1" */
    TGF_E_SIZE,      /* width/height differ from the slot's */
    TGF_E_GRID,      /* columns/rows are not 16/10 */
    TGF_E_FLAGS,     /* an unknown flag bit is set */
    TGF_E_LENGTH,    /* the file is not exactly 16 + w*h*4 bytes */
};

static inline const char *tgf_strerror(int e) {
    switch (e) {
    case TGF_OK: return "ok";
    case TGF_E_SHORT: return "shorter than its header";
    case TGF_E_MAGIC: return "not a TGF1 file";
    case TGF_E_SIZE: return "wrong sheet size for this slot";
    case TGF_E_GRID: return "grid is not 16x10";
    case TGF_E_FLAGS: return "unknown flags";
    case TGF_E_LENGTH: return "wrong file length";
    default: return "?";
    }
}

static inline unsigned tgf_u16(const unsigned char *p) { return (unsigned)p[0] | (unsigned)p[1] << 8; }
static inline uint32_t tgf_u32(const unsigned char *p) {
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

/* Bytes of a valid file for a w x h sheet. */
static inline size_t tgf_file_size(int w, int h) { return TGF_HEADER + (size_t)w * (size_t)h * 4; }

/* Check the header (`n` bytes at `hdr`) against the slot's sheet size; the flags go to *flags. */
static inline int tgf_check_header(const unsigned char *hdr, size_t n, int want_w, int want_h, uint32_t *flags) {
    if (n < TGF_HEADER) return TGF_E_SHORT;
    if (memcmp(hdr, "TGF1", 4)) return TGF_E_MAGIC;
    if (tgf_u16(hdr + 4) != (unsigned)want_w || tgf_u16(hdr + 6) != (unsigned)want_h) return TGF_E_SIZE;
    if (tgf_u16(hdr + 8) != TGF_COLS || tgf_u16(hdr + 10) != TGF_ROWS) return TGF_E_GRID;
    uint32_t f = tgf_u32(hdr + 12);
    if (f & ~TGF_FLAG_PREMULTIPLIED) return TGF_E_FLAGS;
    if (flags) *flags = f;
    return TGF_OK;
}

/* Header and length together: the whole file, `len` bytes. */
static inline int tgf_check(const unsigned char *file, size_t len, int want_w, int want_h, uint32_t *flags) {
    int e = tgf_check_header(file, len, want_w, want_h, flags);
    if (e) return e;
    return len == tgf_file_size(want_w, want_h) ? TGF_OK : TGF_E_LENGTH;
}

/* Straight alpha to premultiplied, in place: each colour byte becomes round(c * a / 255). */
static inline void tgf_premultiply(unsigned char *bgra, size_t npix) {
    for (size_t i = 0; i < npix; i++, bgra += 4) {
        unsigned a = bgra[3];
        if (a == 255) continue;
        for (int c = 0; c < 3; c++) bgra[c] = (unsigned char)((bgra[c] * a + 127) / 255);
    }
}

/* Premultiplied to straight alpha, in place: round(c * 255 / a), at most 255; a = 0 gives 0. */
static inline void tgf_unpremultiply(unsigned char *bgra, size_t npix) {
    for (size_t i = 0; i < npix; i++, bgra += 4) {
        unsigned a = bgra[3];
        if (a == 255) continue;
        for (int c = 0; c < 3; c++) {
            unsigned v = a ? (bgra[c] * 255u + a / 2) / a : 0;
            bgra[c] = (unsigned char)(v > 255 ? 255 : v);
        }
    }
}

/* Bring the file's pixels (with its flags) to what EW expects. */
static inline void tgf_prepare(unsigned char *bgra, size_t npix, uint32_t flags) {
    int file_pm = (flags & TGF_FLAG_PREMULTIPLIED) != 0;
    if (TGF_EW_PREMULTIPLIED && !file_pm) tgf_premultiply(bgra, npix);
    else if (!TGF_EW_PREMULTIPLIED && file_pm) tgf_unpremultiply(bgra, npix);
}

/* Copy a w x h BGRA sheet (rows of w*4 bytes) into a locked bitmap. Refuses (-1) unless the lock
 * is 4 bytes per pixel with rows of at least w*4 bytes (and at most twice that: a garbage pitch
 * must not scale an offset). Bytes between rows are left alone. */
static inline int tgf_blit(unsigned char *dst, int pitch_x, int pitch_y, const unsigned char *src, int w, int h) {
    if (!dst || !src || w <= 0 || h <= 0 || pitch_x != 4 || pitch_y < w * 4 || pitch_y > w * 8) return -1;
    for (int y = 0; y < h; y++) memcpy(dst + (size_t)y * (size_t)pitch_y, src + (size_t)y * (size_t)w * 4, (size_t)w * 4);
    return 0;
}

#endif
