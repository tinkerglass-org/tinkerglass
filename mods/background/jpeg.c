/*
 * jpeg — baseline JPEG encoder, see jpeg.h.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include "jpeg.h"

#include <errno.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* zigzag position k → index in the 8x8 block (row-major) */
static const uint8_t ZZ[64] = {
    0,  1,  8,  16, 9,  2,  3,  10, 17, 24, 32, 25, 18, 11, 4,  5,  12, 19, 26, 33, 40, 48,
    41, 34, 27, 20, 13, 6,  7,  14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23,
    30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
};

/* Annex K.1: luminance and chrominance quantisation tables (row-major) */
static const uint8_t QL[64] = {
    16, 11, 10, 16, 24,  40,  51,  61,  12, 12, 14, 19, 26,  58,  60,  55,
    14, 13, 16, 24, 40,  57,  69,  56,  14, 17, 22, 29, 51,  87,  80,  62,
    18, 22, 37, 56, 68,  109, 103, 77,  24, 35, 55, 64, 81,  104, 113, 92,
    49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
};
static const uint8_t QC[64] = {
    17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99,
    99, 99, 47, 66, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
};

/* Annex K.3: the standard Huffman tables (code lengths 1..16, then symbols) */
static const uint8_t DC_L_BITS[16] = { 0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0 };
static const uint8_t DC_C_BITS[16] = { 0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0 };
static const uint8_t DC_VALS[12] = { 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11 };
static const uint8_t AC_L_BITS[16] = { 0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d };
static const uint8_t AC_L_VALS[162] = {
    0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71,
    0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72,
    0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37,
    0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
    0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83,
    0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3,
    0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
    0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
    0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
};
static const uint8_t AC_C_BITS[16] = { 0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77 };
static const uint8_t AC_C_VALS[162] = {
    0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22,
    0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1,
    0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36,
    0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
    0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a,
    0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a,
    0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba,
    0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
    0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
};

/* DCT-II basis, 8192 * C(u)/2 * cos((2x+1)u pi/16), C(0) = 1/sqrt(2): the
 * orthonormal 8-point transform JPEG uses, in 13-bit fixed point */
static const int32_t T[8][8] = {
    { 2896, 2896, 2896, 2896, 2896, 2896, 2896, 2896 },
    { 4017, 3406, 2276, 799, -799, -2276, -3406, -4017 },
    { 3784, 1567, -1567, -3784, -3784, -1567, 1567, 3784 },
    { 3406, -799, -4017, -2276, 2276, 4017, 799, -3406 },
    { 2896, -2896, -2896, 2896, 2896, -2896, -2896, 2896 },
    { 2276, -4017, 799, 3406, -3406, -799, 4017, -2276 },
    { 1567, -3784, 3784, -1567, -1567, 3784, -3784, 1567 },
    { 799, -2276, 3406, -4017, 4017, -3406, 2276, -799 },
};

typedef struct {
    uint16_t code[256];
    uint8_t size[256];
} huff;

typedef struct {
    int fd, err;
    uint32_t acc;
    int nbits;
    size_t n;
    uint8_t buf[32768];
} writer;

static void flush(writer *w) {
    size_t off = 0;
    while (!w->err && off < w->n) {
        ssize_t r = write(w->fd, w->buf + off, w->n - off);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) w->err = 1;
        else off += (size_t)r;
    }
    w->n = 0;
}

static void put(writer *w, uint8_t b) {
    if (w->n == sizeof w->buf) flush(w);
    w->buf[w->n++] = b;
}

static void put16(writer *w, unsigned v) {
    put(w, (uint8_t)(v >> 8));
    put(w, (uint8_t)v);
}

/* n (<= 16) bits, MSB first, with a 0 stuffed after every 0xFF */
static void bits(writer *w, uint32_t v, int n) {
    w->acc = (w->acc << n) | (v & ((1u << n) - 1));
    w->nbits += n;
    while (w->nbits >= 8) {
        uint8_t b = (uint8_t)(w->acc >> (w->nbits - 8));
        put(w, b);
        if (b == 0xFF) put(w, 0);
        w->nbits -= 8;
    }
}

static void build(huff *h, const uint8_t lens[16], const uint8_t *vals) {
    unsigned code = 0, k = 0;
    for (int l = 1; l <= 16; l++, code <<= 1)
        for (int i = 0; i < lens[l - 1]; i++, k++, code++) {
            h->code[vals[k]] = (uint16_t)code;
            h->size[vals[k]] = (uint8_t)l;
        }
}

static void dht(writer *w, int cls_id, const uint8_t lens[16], const uint8_t *vals) {
    int n = 0;
    for (int i = 0; i < 16; i++) n += lens[i];
    put16(w, 0xFFC4);
    put16(w, (unsigned)(2 + 1 + 16 + n));
    put(w, (uint8_t)cls_id);
    for (int i = 0; i < 16; i++) put(w, lens[i]);
    for (int i = 0; i < n; i++) put(w, vals[i]);
}

static int category(int v) {
    unsigned a = (unsigned)(v < 0 ? -v : v);
    int n = 0;
    while (a) { n++; a >>= 1; }
    return n;
}

/* forward DCT, quantisation and entropy coding of one 8x8 block of samples
 * (level-shifted, -128..127) */
static void block(writer *w, const int16_t in[64], const uint16_t q[64], int *dc, const huff *hdc, const huff *hac) {
    int32_t tmp[64];
    int16_t out[64];
    for (int y = 0; y < 8; y++)          /* rows; 3 fractional bits kept */
        for (int u = 0; u < 8; u++) {
            int32_t s = 0;
            for (int x = 0; x < 8; x++) s += in[y * 8 + x] * T[u][x];
            tmp[y * 8 + u] = (s + (1 << 9)) >> 10;
        }
    for (int v = 0; v < 8; v++)          /* columns, then divide by 2^16 * q, rounded half away from 0 */
        for (int u = 0; u < 8; u++) {
            int32_t s = 0;
            for (int y = 0; y < 8; y++) s += tmp[y * 8 + u] * T[v][y];
            int32_t d = (int32_t)q[v * 8 + u] << 16, a = s < 0 ? -s : s;
            int32_t r = (a + (d >> 1)) / d;
            out[v * 8 + u] = (int16_t)(s < 0 ? -r : r);
        }

    int diff = out[0] - *dc, c = category(diff);
    *dc = out[0];
    bits(w, hdc->code[c], hdc->size[c]);
    if (c) bits(w, (uint32_t)(diff < 0 ? diff - 1 : diff), c);
    int run = 0;
    for (int k = 1; k < 64; k++) {
        int v = out[ZZ[k]];
        if (!v) { run++; continue; }
        for (; run > 15; run -= 16) bits(w, hac->code[0xF0], hac->size[0xF0]);
        c = category(v);
        int sym = run << 4 | c;
        bits(w, hac->code[sym], hac->size[sym]);
        bits(w, (uint32_t)(v < 0 ? v - 1 : v), c);
        run = 0;
    }
    if (run) bits(w, hac->code[0], hac->size[0]);
}

static void scale_table(uint16_t out[64], const uint8_t base[64], int quality) {
    int s = quality < 50 ? 5000 / quality : 200 - 2 * quality;
    for (int i = 0; i < 64; i++) {
        int v = (base[i] * s + 50) / 100;
        out[i] = (uint16_t)(v < 1 ? 1 : v > 255 ? 255 : v);
    }
}

static void header(writer *w, int width, int height, const uint16_t ql[64], const uint16_t qc[64]) {
    static const uint8_t jfif[] = { 'J', 'F', 'I', 'F', 0, 1, 1, 0, 0, 1, 0, 1, 0, 0 };
    put16(w, 0xFFD8);
    put16(w, 0xFFE0);
    put16(w, 2 + sizeof jfif);
    for (size_t i = 0; i < sizeof jfif; i++) put(w, jfif[i]);
    for (int t = 0; t < 2; t++) {
        const uint16_t *q = t ? qc : ql;
        put16(w, 0xFFDB);
        put16(w, 67);
        put(w, (uint8_t)t);
        for (int k = 0; k < 64; k++) put(w, (uint8_t)q[ZZ[k]]);
    }
    put16(w, 0xFFC0);
    put16(w, 17);
    put(w, 8);
    put16(w, (unsigned)height);
    put16(w, (unsigned)width);
    put(w, 3);
    for (int c = 1; c <= 3; c++) {
        put(w, (uint8_t)c);
        put(w, 0x11);                    /* no subsampling */
        put(w, c == 1 ? 0 : 1);
    }
    dht(w, 0x00, DC_L_BITS, DC_VALS);
    dht(w, 0x10, AC_L_BITS, AC_L_VALS);
    dht(w, 0x01, DC_C_BITS, DC_VALS);
    dht(w, 0x11, AC_C_BITS, AC_C_VALS);
    put16(w, 0xFFDA);
    put16(w, 12);
    put(w, 3);
    for (int c = 1; c <= 3; c++) {
        put(w, (uint8_t)c);
        put(w, c == 1 ? 0x00 : 0x11);
    }
    put(w, 0);
    put(w, 63);
    put(w, 0);
}

int jpg_encode(int fd, int width, int height, int quality, jpg_rows_fn rows, void *ctx) {
    if (width < 1 || height < 1 || width > 65535 || height > 65535) return -1;
    if (quality < 1) quality = 1;
    if (quality > 100) quality = 100;
    writer *w = malloc(sizeof *w);
    huff *hf = malloc(4 * sizeof *hf);
    unsigned char *rgb = malloc((size_t)width * JPG_STRIP * 3);
    if (!w || !hf || !rgb) {
        free(w);
        free(hf);
        free(rgb);
        return -1;
    }
    memset(w, 0, offsetof(writer, buf));
    w->fd = fd;
    build(&hf[0], DC_L_BITS, DC_VALS);
    build(&hf[1], AC_L_BITS, AC_L_VALS);
    build(&hf[2], DC_C_BITS, DC_VALS);
    build(&hf[3], AC_C_BITS, AC_C_VALS);
    uint16_t ql[64], qc[64];
    scale_table(ql, QL, quality);
    scale_table(qc, QC, quality);
    header(w, width, height, ql, qc);

    int dc[3] = { 0, 0, 0 };
    for (int y0 = 0; y0 < height && !w->err; y0 += JPG_STRIP) {
        int n = height - y0 < JPG_STRIP ? height - y0 : JPG_STRIP;
        rows(ctx, y0, n, rgb);
        for (int x0 = 0; x0 < width; x0 += 8) {
            int16_t blk[3][64];
            for (int y = 0; y < 8; y++)
                for (int x = 0; x < 8; x++) {
                    /* past the edge: repeat the last line or column */
                    int sx = x0 + x < width ? x0 + x : width - 1, sy = y < n ? y : n - 1;
                    const unsigned char *p = rgb + ((size_t)sy * width + sx) * 3;
                    int32_t r = p[0], g = p[1], b = p[2];
                    /* JFIF YCbCr (BT.601 full range), 16-bit fixed point, minus 128 */
                    int32_t Y = (19595 * r + 38470 * g + 7471 * b + 32768) >> 16;
                    int32_t cb = (-11059 * r - 21709 * g + 32768 * b + (128 << 16) + 32768) >> 16;
                    int32_t cr = (32768 * r - 27439 * g - 5329 * b + (128 << 16) + 32768) >> 16;
                    blk[0][y * 8 + x] = (int16_t)(Y - 128);
                    blk[1][y * 8 + x] = (int16_t)((cb > 255 ? 255 : cb) - 128);
                    blk[2][y * 8 + x] = (int16_t)((cr > 255 ? 255 : cr) - 128);
                }
            block(w, blk[0], ql, &dc[0], &hf[0], &hf[1]);
            block(w, blk[1], qc, &dc[1], &hf[2], &hf[3]);
            block(w, blk[2], qc, &dc[2], &hf[2], &hf[3]);
        }
    }
    if (w->nbits) bits(w, 0x7F, 8 - w->nbits);   /* pad the last byte with 1s */
    put16(w, 0xFFD9);
    flush(w);
    int err = w->err;
    free(w);
    free(hf);
    free(rgb);
    return err ? -1 : 0;
}
