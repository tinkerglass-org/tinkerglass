/* Host driver for the loader's health reports on a fake clock: argv[1] is the second at which
 * the UI draws its first frame. Prints every report the loader wrote, as "<second> <report>",
 * then "done <second>" when the health thread ends (or "gone on" past 120 s). "crash": a fault in a child of
 * this process, which has the loader's handler too; prints "<pid> <child's pid> <ms>" and the record.
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>

void fake_sleep(int ms);
#define tgc_sleep_ms fake_sleep
#include "../loader.c"
#undef tgc_sleep_ms

static int g_now, g_drawn_at;
static char g_report[TGC_PATH_MAX], g_seen[200];

static unsigned long fake_frames(void) { return g_now >= g_drawn_at ? 5 : 0; }

/* the report written in the second that just ended, when it is a new one */
static void show(void) {
    char line[200];
    if (tgc_read(g_report, line, sizeof line) <= 0 || !strcmp(line, g_seen)) return;
    snprintf(g_seen, sizeof g_seen, "%s", line);
    printf("%d %s", g_now, line);
}

void fake_sleep(int ms) {
    show();
    g_now += ms / 1000;
    if (g_now > 120) { printf("gone on\n"); exit(0); }
}

static int child_crash(void) {
    char line[600];
    tgc_join(g_crash_path, sizeof g_crash_path, TG_PATH_RUN, TG_FILE_CRASH);
    install_crash_handler();
    const pid_t pid = fork();
    if (pid == 0) { raise(SIGSEGV); _exit(0); }
    waitpid(pid, NULL, 0);
    if (tgc_read(g_crash_path, line, sizeof line) <= 0) return 1;
    printf("%d %d %lld\n%s", (int)getpid(), (int)pid, (long long)tgc_mono_ms(), line);
    return 0;
}

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    if (!strcmp(argv[1], "crash")) return child_crash();
    g_drawn_at = atoi(argv[1]);
    static const tg_display_api display = { .frames = fake_frames };
    svc_register(TG_SERVICE_DISPLAY, TG_DISPLAY_VERSION, &display);
    g_loaded = g_expected = 1;
    tgc_join(g_report, sizeof g_report, TG_PATH_RUN, TG_FILE_HEALTH);
    health_thread(NULL);
    show();
    printf("done %d\n", g_now);
    return 0;
}
