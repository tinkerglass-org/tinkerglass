/* SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef TG_PALETTE_H
#define TG_PALETTE_H

#include <stdint.h>

enum tg_palette_role {
    TG_PAL_BG_TOP, TG_PAL_BG_BOTTOM, TG_PAL_LINE, TG_PAL_TEXT, TG_PAL_MUTED,
    TG_PAL_ACCENT, TG_PAL_ACCENT_INK, TG_PAL_MARK_END, TG_PAL_OFF,
    TG_PAL_CARD, TG_PAL_CARD_EDGE, TG_PAL_RAIL, TG_PAL_RAIL_ROW,
    TG_PAL_TILE, TG_PAL_SELECTION, TG_PAL_CHIP, TG_PAL_DEEP,
    TG_PAL_DIM_BG, TG_PAL_DIM_ACCENT, TG_PAL_DIM_TEXT, TG_PAL_FAINT_TEXT,
    TG_PAL_LOG_BG, TG_PAL_LOG_TEXT, TG_PAL_DIRTY_TEXT, TG_PAL_COUNT
};

/* Straight-alpha 0xAARRGGBB; warning, error and status colors stay independent. */
typedef struct { uint32_t color[TG_PAL_COUNT]; } tg_palette;

#endif
