/* SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef THEME_PALETTE_H
#define THEME_PALETTE_H

#include <string.h>
#include "tg_palette.h"
#include "gen/tg_themes_contract.h"

static const char *const THEME_NAMES[] = TG_THEME_NAMES;
static const char *const THEME_ROLES[] = TG_THEME_ROLES;
static const tg_palette THEME_PALETTES[] = {
    { .color = TG_THEME_TINKERGLASS }, { .color = TG_THEME_EMBER },
    { .color = TG_THEME_OCEAN }, { .color = TG_THEME_VIOLET },
    { .color = TG_THEME_JOSHUA }, { .color = TG_THEME_NEON },
};

static const struct { uint32_t rgb; int role; } THEME_STOCK[] = {
    { TG_THEME_STOCK_ACCENT, TG_PAL_ACCENT },
    { TG_THEME_STOCK_BACKGROUND, TG_PAL_CARD },
    { TG_THEME_STOCK_DIALOG, TG_PAL_RAIL },
    { TG_THEME_STOCK_SURFACE, TG_PAL_TILE },
    { TG_THEME_STOCK_MUTED, TG_PAL_MUTED },
    { TG_THEME_STOCK_TOOLBAR, TG_PAL_CHIP },
    { TG_THEME_STOCK_RCNORMAL, TG_PAL_RAIL_ROW },
    { TG_THEME_STOCK_RCFOCUS, TG_PAL_SELECTION },
};

/* NULL keeps each UI's original palette, including when the mod is not selected. */
static inline const tg_palette *theme_palette(const char *name) {
    if (name)
        for (size_t i = 1; i <= sizeof THEME_PALETTES / sizeof THEME_PALETTES[0]; i++)
            if (!strcmp(name, THEME_NAMES[i])) return &THEME_PALETTES[i - 1];
    return NULL;
}

/* Preserve role opacity (notably translucent dividers); settings contain RGB. */
static inline const char *theme_custom_palette(tg_palette *palette, const char *const *values) {
    *palette = THEME_PALETTES[0];
    for (int i = 0; i < TG_THEME_ROLES_COUNT; i++) {
        const char *value = values[i];
        if (!value || strlen(value) != 7 || value[0] != '#') return THEME_ROLES[i];
        uint32_t rgb = 0;
        for (int j = 1; j < 7; j++) {
            unsigned char c = (unsigned char)value[j];
            int digit = c >= '0' && c <= '9' ? c - '0' :
                        c >= 'a' && c <= 'f' ? c - 'a' + 10 :
                        c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
            if (digit < 0) return THEME_ROLES[i];
            rgb = rgb << 4 | (unsigned)digit;
        }
        palette->color[i] = (palette->color[i] & 0xff000000u) | rgb;
    }
    return NULL;
}

static inline uint32_t theme_stock_rgb(const tg_palette *p, uint32_t rgb) {
    if (!p) return rgb;
    for (size_t i = 0; i < sizeof THEME_STOCK / sizeof THEME_STOCK[0]; i++)
        if (rgb == THEME_STOCK[i].rgb) return p->color[THEME_STOCK[i].role] & 0xffffffu;
    return rgb;
}

static inline uint32_t theme_premul(uint32_t rgb, unsigned alpha) {
    unsigned scale = alpha + 1;
    return alpha << 24 | (((rgb >> 16) & 255) * scale >> 8) << 16 |
           (((rgb >> 8) & 255) * scale >> 8) << 8 | ((rgb & 255) * scale >> 8);
}

static inline uint32_t theme_stock_pixel(const tg_palette *p, uint32_t pixel) {
    unsigned alpha = pixel >> 24;
    if (!p || !alpha || !(pixel & 0xffffffu)) return pixel;
    for (size_t i = 0; i < sizeof THEME_STOCK / sizeof THEME_STOCK[0]; i++) {
        if (pixel == theme_premul(THEME_STOCK[i].rgb, alpha))
            return theme_premul(p->color[THEME_STOCK[i].role], alpha);
    }
    return pixel;
}

static inline int theme_brightness(uint32_t pixel) {
    unsigned alpha = pixel >> 24;
    return (((pixel >> 16 & 255) + (pixel >> 8 & 255) + (pixel & 255)) * 255 + alpha / 2) / alpha;
}

static inline uint32_t theme_background_pixel(const tg_palette *p, uint32_t pixel,
                                             int role, unsigned opacity) {
    if (!p || !(pixel >> 24)) return pixel;
    uint32_t rgb = p->color[role];
    if (role == TG_PAL_CARD) {
        /* The rounded panel bitmap contains both fill and stroke. Recover their
         * mix before recoloring, rather than flattening the stroke into the fill. */
        int base = theme_brightness(TG_THEME_STOCK_MENU_BACKGROUND_FILL);
        int edge = theme_brightness(TG_THEME_STOCK_MENU_BACKGROUND_BORDER);
        int weight = (theme_brightness(pixel) - base) * 255 / (edge - base);
        if (weight < 0) weight = 0;
        if (weight > 255) weight = 255;
        rgb = 0;
        for (int sh = 0; sh < 24; sh += 8) {
            unsigned a = p->color[TG_PAL_CARD] >> sh & 255;
            unsigned b = p->color[TG_PAL_CARD_EDGE] >> sh & 255;
            rgb |= ((a * (255 - weight) + b * weight + 127) / 255) << sh;
        }
        opacity += ((TG_THEME_STOCK_MENU_BACKGROUND_BORDER >> 24) - opacity) * weight / 255;
    }
    unsigned alpha = ((pixel >> 24) * 255 + opacity / 2) / opacity;
    return theme_premul(rgb, alpha > 255 ? 255 : alpha);
}

#endif
