/* Host driver for keepawake.h: a fake IdleManager whose state, busy reasons and
 * calls to become_busy/leave_busy can be driven from stdin, one command per line:
 *   state <n>       set IdleManager state
 *   reason <n>      set DJI's busy reason mask
 *   tick 0|1        one round, lease not held or held
 *   show            print "state=<n> held=<n> become=<n> leave=<n> auto=<n>"
 * The fake become_busy enters BUSY at once; leave_busy returns to ACTIVE.
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#include <stdio.h>

#include "../keepawake.h"

static struct { int state, reasons, become, leave, auto_calls; } idle = { IDLE_ACTIVE, 0, 0, 0, 0 };

static void *auto_object(void *cls, void *vmt) {
    (void)cls;
    (void)vmt;
    idle.auto_calls++;
    return &idle;
}
static int state(void *self) { return ((typeof(idle) *)self)->state; }
static int reasons(void *self) { return ((typeof(idle) *)self)->reasons; }
static void become_busy(void *self) {
    typeof(idle) *i = self;
    i->become++;
    i->state = IDLE_BUSY;
}
static void leave_busy(void *self) {
    typeof(idle) *i = self;
    i->leave++;
    if (i->state == IDLE_BUSY && !(i->reasons & 0xff)) i->state = IDLE_ACTIVE;
}

int main(void) {
    const idle_awake_ops ops = {
        (void *)1, (void *)2, auto_object, state, reasons, become_busy, leave_busy,
    };
    idle_awake awake = { 0 };
    char line[64];
    int v;
    while (fgets(line, sizeof line, stdin)) {
        if (sscanf(line, "state %d", &v) == 1) idle.state = v;
        else if (sscanf(line, "reason %d", &v) == 1) idle.reasons = v;
        else if (sscanf(line, "tick %d", &v) == 1) idle_awake_tick(&awake, v, &ops);
        else if (line[0] == 's')
            printf("state=%d held=%d become=%d leave=%d auto=%d\n", idle.state, awake.held, idle.become, idle.leave,
                   idle.auto_calls);
    }
    return 0;
}
