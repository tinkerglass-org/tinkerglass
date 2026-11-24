/*
 * choice — which picture the background mod serves, from its settings.
 * Header-only so a host test can drive it. SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef BG_CHOICE_H
#define BG_CHOICE_H

#include <stdio.h>
#include <string.h>

#include "gen.h"

#define BG_MINE_NAME "My picture"        /* the uploaded picture */
#define BG_STOCK_NAME "DJI picture"      /* the stock file */

enum { BG_STOCK = -1, BG_MINE = -2 };    /* else a preset (gen.h) */

/* picture, enabled: the settings `picture` and `enabled` (mod 2.x), NULL when
 * unset; mine: the uploaded picture exists. An unknown picture is the default
 * preset, and "My picture" without one is DJI's (as before the presets). */
static inline int bg_decide(const char *picture, const char *enabled, int mine) {
    if (!picture) {
        /* settings from mod 2.x (remove after 2027-03): enabled=0 meant DJI's
         * picture, else an uploaded picture was shown */
        return enabled && !strcmp(enabled, "0") ? BG_STOCK : mine ? BG_MINE : 0;
    }
    if (!strcmp(picture, BG_MINE_NAME)) return mine ? BG_MINE : BG_STOCK;
    if (!strcmp(picture, BG_STOCK_NAME)) return BG_STOCK;
    int p = bg_preset_find(picture);
    return p >= 0 ? p : 0;
}

/* File name of a drawn preset in the mod's data folder; a new BG_GEN_VERSION
 * makes the old files stale (they are removed when the next one is drawn). */
static inline int bg_cache_name(int preset, char *out, size_t n) {
    return snprintf(out, n, "gen-%s-%d.jpg", bg_preset_slug(preset), BG_GEN_VERSION);
}

#endif
