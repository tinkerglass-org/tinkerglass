// SPDX-License-Identifier: AGPL-3.0-or-later
/* Exercise the production session entry points with mock init and a fake root. */
#ifndef TG_HOST
#error host only
#endif
#define tgc_sleep_ms fixture_wait
#define tgc_mono_ms fixture_now
#include "../session.c"
#undef tgc_sleep_ms
#undef tgc_mono_ms
#include <assert.h>

static int stops, restores, stopped, refuse, restart, unknown;
static int waited, timing;
int64_t fixture_now(void) { return 60000; }
void fixture_wait(int ms) {
    if (timing) waited += ms;
    else if (ms != 100) usleep(ms * 1000);
}

static long age(const char *ticks, long hz, int64_t now) {
    char stat[256];
    snprintf(stat, sizeof stat, "23 (DJI ) Home) S 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 %s 23", ticks);
    return g2_age_ms(stat, 23, hz, now);
}

int plat_service(const char *service, int start) {
    assert(!strcmp(service, TG_INIT_UI_SERVICE));
    if (start) restores++;
    else stops++;
    if (refuse) return -1;
    stopped = !start;
    return 0;
}

int plat_service_state(const char *service, char *out, size_t n) {
    assert(!strcmp(service, TG_INIT_UI_SERVICE));
    if (unknown && stopped) return -1;
    if (restart && stopped && --restart == 0) stopped = 0;
    return snprintf(out, n, "%s", stopped ? "stopped" : "running");
}

int main(int argc, char **argv) {
    assert(argc == 2 && getenv("TG_ROOT"));
    if (!strcmp(argv[1], "timing")) {
        assert(age("100", 100, 16009) == 14999);
        assert(age("100", 100, 16010) == 15000);
        assert(age("250", 250, 16004) == 15000);
        assert(age("1000", 1000, 1000) == 0);
        assert(age("100", 100, 999) == -1);
        assert(age("100", 0, 60000) == -1);
        assert(age("0", 100, 60000) == -1);
        assert(age("-1", 100, 60000) == -1);
        assert(age("100x", 100, 60000) == -1);
        assert(age("18446744073709551616", 100, 60000) == -1);
        char short_stat[] = "23 (DJI) S 4 5 6";
        assert(g2_age_ms(short_stat, 23, 100, 60000) == -1);
        timing = 1;
        settle_child(23, 60000 - UI_SETTLE_MS);
        assert(!waited);
        settle_child(23, 60000 - UI_SETTLE_MS + 1);
        assert(waited == 1);
        settle_child(23, 0);
        settle_child(23, 60001);
        assert(waited == 1 + UI_SETTLE_MS * 2);
        return 0;
    }
    if (!strcmp(argv[1], "denied")) {
        assert(stop_stock(0) < 0 && !stops && !restores);
        return 0;
    }
    if (!strcmp(argv[1], "age")) {
        assert(stop_stock(0) < 0 && !stops && !restores);
        return 0;
    }
    if (!strcmp(argv[1], "service")) {
        refuse = 1;
        assert(stop_stock(0) < 0 && stops == 1 && !stopped);
        refuse = 0;
        restart = 20;
        assert(stop_stock(0) < 0 && !stopped);
        unknown = 1;
        assert(stop_stock(0) < 0 && stopped);
        unknown = 0;
        restore_stock("unconfirmed");
        assert(restores == 1 && !stopped);
        assert(stop_stock(0) == 0 && stopped);
        assert(stop_stock(1) == 0 && stops == 4);
        restore_stock("test");
        assert(!stopped && restores == 2);
        return 0;
    }
    if (!strcmp(argv[1], "spawn")) {
        int status;
        pid_t child = spawn_ui("loader.so:display.so", 1, "/fixture/version");
        assert(child > 1 && waitpid(child, &status, 0) == child);
        assert(WIFEXITED(status) && WEXITSTATUS(status) == 0);
        return 0;
    }
    assert(!strcmp(argv[1], "health"));
    char report[300], p[TGC_PATH_MAX];
    runf(p, sizeof p, TG_FILE_HEALTH);
    assert(tgc_write_str(p, "pid=24 loaded=3 expected=3 frames=0 t=30\n") == 0);
    assert(!is_healthy(24, 3, report, sizeof report));
    assert(tgc_write_str(p, "pid=24 loaded=3 expected=3 frames=4 t=30\n") == 0);
    assert(!is_healthy(25, 3, report, sizeof report));
    assert(is_healthy(24, 3, report, sizeof report));
    return 0;
}
