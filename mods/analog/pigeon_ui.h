// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef ANALOG_PIGEON_UI_H
#define ANALOG_PIGEON_UI_H
#include <unistd.h>
#include "gen/tg_analog_contract.h"
#include "tg_contract.h"
#include "tgc.h"
#include "view/pigeon_stream.h"

/* A relay can deliver manual frequency requests. SEARCH still requires
 * verified live tuning. Both the matrix and quick bar follow this rule. */
static inline int pigeon_relay(void) {
    char path[TGC_PATH_MAX];
    return TG_RECEIVER_LAYOUT == 2 &&
           access(tgc_path(path, sizeof path, PIGEON_STAGE "/pigeon_nf.ready"), F_OK) == 0;
}
static inline int channel_available(int mhz) {
    return !TG_RECEIVER_FIXED_MHZ || mhz == TG_RECEIVER_FIXED_MHZ || (pigeon_nf(mhz) && pigeon_relay());
}
#endif
