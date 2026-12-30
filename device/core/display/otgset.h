/*
 * DJI's "OTG Wired Connection" setting (Goggles 3 fw 01.00.1600, Goggles N3 fw 01.00.0900). dji_sys tells the UI once
 * per boot that the setting is available; the UI then enables it and applies the saved value. A session starts the UI
 * after that, so its UI never hears it: the setting stays grey, and one saved as on, which keeps phones from connecting,
 * cannot be turned off. The N3 packs the message differently (type and status) and has a mode for phones too, but its UI
 * hands the status to the same function, with the same values.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef OTGSET_H
#define OTGSET_H

#include <stddef.h>

#define OTGSET_SYM_INSTANCE "_ZN10OtgManager11getInstanceEv"
#define OTGSET_SYM_STATUS "_ZN10OtgManager15handleOtgStatusE16GLASS_OTG_STATUS"
#define OTGSET_AVAILABLE 0      /* GLASS_OTG_STATUS: the setting can be used */
#define OTGSET_RETRY_MS 1000    /* as dji_sys, while the UI is not ready for it */
#define OTGSET_TRIES 60

typedef void *(*otgset_instance_fn)(void);
typedef int (*otgset_status_fn)(void *manager, int status);
typedef struct { int tries, done; long at; } otgset;

/* instance() creates the manager: without dji_sys' message nothing else does. Returns 1 when the UI took the status,
 * -1 when this gives up, else 0. */
static inline int otgset_step(otgset *s, long now, otgset_instance_fn instance, otgset_status_fn status) {
    if (s->done || (s->tries && now - s->at < OTGSET_RETRY_MS)) return 0;
    s->at = now;
    s->tries++;
    void *manager = instance && status ? instance() : NULL;
    if (manager && status(manager, OTGSET_AVAILABLE) == 0) { s->done = 1; return 1; }
    if (s->tries < OTGSET_TRIES) return 0;
    s->done = 1;
    return -1;
}

#endif
