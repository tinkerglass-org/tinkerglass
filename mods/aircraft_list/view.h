/*
 * view.h — which rows of DJI's Select Aircraft list are shown (pure, host-tested in test/).
 *
 * DJI's list is a table of product types (DuStatusMenu::UavSwitchDataSource, filled once at UI
 * start from the registered aircraft). The mod leaves that table alone and shows a view of it:
 * the rows whose type is not hidden, plus the selected row whatever the setting, so the radio
 * mark always has a row to sit on.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef AL_VIEW_H
#define AL_VIEW_H

#define AL_LUT_MAX 13   /* DJI's table: int[13] */

/* The product types DJI's table holds on 01.00.1600, in its order; mod.json has one setting
 * "show_<type>" for each, in the same order. A type not listed here is always shown. */
static const int AL_TYPES[] = { 152, 159, 182, 158, 289, 124, 140, 141, 120, 126 };
#define AL_NTYPES ((int)(sizeof AL_TYPES / sizeof AL_TYPES[0]))

/* hide: bit i hides AL_TYPES[i] */
static inline int al_hidden(int type, unsigned hide) {
    for (int i = 0; i < AL_NTYPES; i++)
        if (AL_TYPES[i] == type) return (int)(hide >> i & 1u);
    return 0;
}

/* The table indices to show, in order, into rows; returns how many. keep: the selected index
 * (shown even when hidden), -1 for none. */
static inline int al_rows(const int *lut, int n, int keep, unsigned hide, int rows[AL_LUT_MAX]) {
    if (n > AL_LUT_MAX) n = AL_LUT_MAX;
    int k = 0;
    for (int i = 0; i < n; i++)
        if (i == keep || !al_hidden(lut[i], hide)) rows[k++] = i;
    return k;
}

/* The row that shows table index idx, or -1. */
static inline int al_row_of(const int *rows, int k, int idx) {
    for (int r = 0; r < k; r++)
        if (rows[r] == idx) return r;
    return -1;
}

#endif
