// SPDX-License-Identifier: AGPL-3.0-or-later
/* osd.c: four small antenna bars and a quality number, drawn into the picture's rows as they are made. */
#ifndef ANALOG_OSD_H
#define ANALOG_OSD_H
#include <stdint.h>

extern int g_osd_on;        /* atomic: the setting signal_bars */

/* power: each antenna's, any unit, or NULL when only `ant` is known; dbm: the strongest antenna's level */
void osd_set(const float *power, int ant, int dbm, int noise_pct, int video);
/* Rows [row0, row1) (even numbers) of a picture just written: draw what of the display lies in them */
void osd_draw(uint8_t *y, uint8_t *uv, int stride, int row0, int row1);
#endif
