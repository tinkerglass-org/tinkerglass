/*
 * gen — generated backgrounds: a few calm, dark pictures drawn from code and
 * written as the JPEG the stock UI loads (jpeg.h).
 *
 * Each preset is a function of the pixel position only (hashes, noise,
 * gradients, a star list), computed in 8-line strips. Floating point uses
 * + - * / and sqrt only, no libm and no fused multiply-add
 * (-ffp-contract=off), so a preset gives the same bytes on the goggles and in
 * the host tests. SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef BG_GEN_H
#define BG_GEN_H

#define BG_W 1920
#define BG_H 1080
#define BG_QUALITY 92
#define BG_GEN_VERSION 2   /* bump when a preset's pixels change: cached files are redrawn */

/* The presets, in the order of mod.json's options; 0 is the default. */
int bg_preset_count(void);
const char *bg_preset_name(int preset);   /* as shown on the goggles, NULL past the end */
const char *bg_preset_slug(int preset);   /* lower case, for file names */
int bg_preset_find(const char *name);     /* index, or -1 */

typedef struct bg_gen bg_gen;

/* Prepare a preset for a w x h picture; NULL on a bad preset or no memory. */
bg_gen *bg_gen_new(int preset, int w, int h);
/* Fill `rows` (<= 8) lines of RGB from line y0 (a jpg_rows_fn, ctx = the gen). */
void bg_gen_rows(void *gen, int y0, int rows, unsigned char *rgb);
void bg_gen_free(bg_gen *g);

/* Draw a preset and write it to fd as JPEG. 0, or -1 on an error. */
int bg_write(int fd, int preset, int w, int h);

#endif
