// SPDX-License-Identifier: AGPL-3.0-or-later
#include <stdio.h>
#include <unistd.h>
#include <string.h>
#include <assert.h>
#include "../../common/tgc.h"
char *tgc_path(char *out, size_t size, const char *path) {
    snprintf(out, size, "./%s", strrchr(path, '/') + 1);
    return out;
}
void tgc_sleep_ms(int ms) { if (ms != 100) usleep(ms * 1000); }
#include "../g2_ui.h"

static const char *initial, *later;
static int requested, deny, observed, change_at;
static const char *changed;
static int state(const char *name, char *st, size_t n) {
    assert(!strcmp(name, TG_INIT_UI_SERVICE));
    if (requested && ++observed == change_at) {
        if (!changed) return -1;
        return snprintf(st, n, "%s", changed);
    }
    return snprintf(st, n, "%s", requested ? later : initial);
}
static int request(const char *name, int start) {
    assert(!strcmp(name, TG_INIT_UI_SERVICE) && !start);
    ++requested;
    return deny ? -1 : 0;
}
static void scenario(const char *before, const char *after, int refuse, int handover, int calls, int result) {
    observed = requested = 0; initial = before; later = after; deny = refuse;
    assert(g2_stop_checked(handover, state, request) == result);
    assert(requested == calls);
}
static int checks, ready_at;
static int restore_request(const char *name, int start) {
    assert(!strcmp(name, TG_INIT_UI_SERVICE) && start);
    ++requested;
    return deny ? -1 : 0;
}
static int recovering(const char *name, char *st, size_t n) {
    assert(!strcmp(name, TG_INIT_UI_SERVICE));
    if (++checks < ready_at && checks > 1) return -1;
    return snprintf(st, n, "running");
}
static void recovery(int refuse, int ready, int count, int expected) {
    requested = checks = 0;
    deny = refuse; ready_at = ready;
    assert(g2_restore_checked(recovering, restore_request) == expected);
    assert(requested == 1 && checks == count);
}
int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "health")) {
        assert(g2_health_ok("pid=1862 loaded=3 expected=3 frames=8 t=30", 1862, 3));
        assert(!g2_health_ok("pid=1862 loaded=3 expected=3 frames=0 t=30", 1862, 3));
        assert(!g2_health_ok("pid=1862 loaded=3 expected=3 frames=-1 t=30", 1862, 3));
        assert(!g2_health_ok("pid=1862 loaded=3 expected=3 frames=8 t=30", 1863, 3));
        assert(!g2_health_ok("pid=1862 loaded=2 expected=3 frames=8 t=30", 1862, 3));
        assert(!g2_health_ok("pid=1862 loaded=3 expected=3 frames=8 t=", 1862, 3));
        assert(!g2_health_ok("pid=1862 loaded=3 expected=3 frames=8 t=30x", 1862, 3));
        return 0;
    }
    if (argc == 2 && !strcmp(argv[1], "service")) {
        recovery(1, 0, 0, G2_HOME_DENIED);
        recovery(0, 0, 2, G2_HOME_READY);
        recovery(0, 5, 6, G2_HOME_READY);
        recovery(0, 49, 50, G2_HOME_READY);
        recovery(0, 50, 50, G2_HOME_UNCONFIRMED);
        scenario("", "", 0, 0, 0, G2_UI_REFUSED);
        scenario("running", "stopped", 1, 0, 1, G2_UI_REFUSED);
        scenario("running", "running", 0, 0, 1, G2_UI_RESTORE);
        scenario("running", "stopping", 0, 0, 1, G2_UI_RESTORE);
        scenario("running", "", 0, 0, 1, G2_UI_RESTORE);
        scenario("running", "stopped", 0, 0, 1, G2_UI_STOPPED);
        assert(observed == 51);
        changed = "running"; change_at = 2;
        scenario("running", "stopped", 0, 0, 1, G2_UI_REFUSED);
        change_at = 51;
        scenario("running", "stopped", 0, 0, 1, G2_UI_REFUSED);
        changed = "restarting"; change_at = 25;
        scenario("running", "stopped", 0, 0, 1, G2_UI_RESTORE);
        changed = NULL;
        scenario("running", "stopped", 0, 0, 1, G2_UI_RESTORE);
        scenario("running", "", 0, 1, 0, G2_UI_REFUSED);
        scenario("stopped", "", 0, 1, 0, G2_UI_STOPPED);
        return 0;
    }
    if (!g2_ui_ready()) return 10;
    if (argc == 2 && g2_target()) {
        if (!strcmp(argv[1], "vanish") && unlink("./runcon")) return 11;
        g2_exec("/system/bin/dji_glasses", "loader.so:display.so", "/ram/version-under-test");
    }
    return 0;
}
