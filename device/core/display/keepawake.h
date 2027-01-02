/* Holds MxPowerManagement::IdleManager busy while an app holds the display lease.
 *
 * Goggles 2's stock dji_glasses sleeps after ~6.5 min without input: its IdleManager
 * sleep timeout asks SysMode for power level 3, which resets the radio die and makes
 * sa_bootctrl reflash the stock modem images.  While an app has hidden the GUI the
 * goggles are in use and must not sleep.  The busy hold has no reason of its own (not
 * EnterBusy), the same way stock_ui.c keeps the stock UI awake on Goggles 3 and N3:
 * DJI's own busy reasons stay untouched, and the hold is dropped once the lease ends
 * and no DJI reason remains.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef TG_KEEPAWAKE_H
#define TG_KEEPAWAKE_H

/* MxPowerManagement::IdleManager's state values */
enum { IDLE_ACTIVE = 0, IDLE_SCREENSAVER = 1, IDLE_BUSY = 3, IDLE_AWAY = 4 };

typedef struct {
    void *cls;                              /* DuPowerManagementgIdleManager */
    void *vmt;                              /* __vmt_DuPowerManagementIdleManager */
    void *(*auto_object)(void *, void *);   /* EwGetAutoObject */
    int (*state)(void *);                   /* MxPowerManagementIdleManager_OnGetState */
    int (*reasons)(void *);                 /* MxPowerManagementIdleManager_Busy */
    void (*become_busy)(void *);            /* MxPowerManagementIdleManager_onBecomeBusy */
    void (*leave_busy)(void *);             /* MxPowerManagementIdleManager_onLeaveBusy */
} idle_awake_ops;

typedef struct { int held, entered; } idle_awake;

static inline int idle_awake_ready(const idle_awake_ops *o) {
    return o && o->cls && o->vmt && o->auto_object && o->state && o->reasons && o->become_busy && o->leave_busy;
}

/* One round on the UI thread.  want: the lease is held.  Returns 1 when it closed
 * the screensaver or entered busy, 2 when it released its own busy. */
static inline int idle_awake_tick(idle_awake *a, int want, const idle_awake_ops *o) {
    if (!idle_awake_ready(o) || (!want && !a->held)) return 0;
    void *idle = o->auto_object(o->cls, o->vmt);
    if (!idle) return 0;
    const int state = o->state(idle);
    /* A lease can start while DJI is already busy, even with no reason bits.
     * Once we see another state, any previous hold has ended. */
    if (state != IDLE_BUSY) a->entered = 0;
    int did = 0;
    if (want && (state == IDLE_ACTIVE || state == IDLE_SCREENSAVER || state == IDLE_AWAY)) {
        o->become_busy(idle);
        a->entered = 1;
        did = 1;
    }
    if (!want && a->entered && state == IDLE_BUSY && !(o->reasons(idle) & 0xff)) {
        o->leave_busy(idle);
        did = 2;
    }
    if (!want) a->entered = 0;
    a->held = want;
    return did;
}

#endif
