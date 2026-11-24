/*
 * jpeg — a small baseline JPEG encoder (ITU T.81), written for the stock UI's
 * image loader, which decodes JPEG in hardware.
 *
 * The output has the structure of DJI's own pictures in
 * /system/etc/extern_bitmap: JFIF, baseline, 8 bit, three components without
 * subsampling (4:4:4), the two quantisation tables and the four standard
 * Huffman tables of Annex K, one scan, no restart markers. Integer arithmetic
 * only, so the bytes are the same on every machine.
 *
 * The picture is pulled strip by strip (8 lines), so memory stays small
 * whatever its size. SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef BG_JPEG_H
#define BG_JPEG_H

#define JPG_STRIP 8

/* Fill `rows` (1..JPG_STRIP) lines of RGB (3 bytes a pixel, w pixels a line)
 * starting at line y0. */
typedef void (*jpg_rows_fn)(void *ctx, int y0, int rows, unsigned char *rgb);

/* Encode a w x h picture (1..65535 each) at `quality` (1..100, IJG scale) to
 * fd. Returns 0, or -1 on a bad size, no memory or a failed write. */
int jpg_encode(int fd, int w, int h, int quality, jpg_rows_fn rows, void *ctx);

#endif
