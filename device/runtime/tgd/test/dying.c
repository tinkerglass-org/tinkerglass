// SPDX-License-Identifier: AGPL-3.0-or-later
/* What a UI does that crashes: it gets SIGSEGV and is still there for a while, as the system writes down why. The fake UI
 * execs this (same pid, so tgd is its parent).
 *   dying handler <record> <ms>   as on the goggles: the loader's handler writes its record, the system's handler takes <ms>
 *   dying kernel <record> <ms>    as with a core dump handler on a PC: no record, the kernel holds the killed process
 *   dying survives <record> <ms>  a handler that takes the fault and goes on
 *   dying old <record> <ms>       as handler, with the record of a loader that did not name the process
 *   dying child <record> <ms>     a child of the UI crashed, which has the loader's handler too
 * How long the kernel holds one depends on the PC; here a tracer does it, at the stop before the exit. */
#define _GNU_SOURCE
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/ptrace.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "tgc.h"

static void hold_exit(pid_t pid, int ready, unsigned us) {
    int st;
    if (ptrace(PTRACE_SEIZE, pid, 0, PTRACE_O_TRACEEXIT) < 0) _exit(1);
    if (write(ready, "", 1) < 0) _exit(1);
    while (waitpid(pid, &st, __WALL) == pid && WIFSTOPPED(st)) {
        const int at_exit = st >> 8 == (SIGTRAP | PTRACE_EVENT_EXIT << 8);
        if (at_exit) usleep(us);
        ptrace(PTRACE_CONT, pid, 0, at_exit || WSTOPSIG(st) == SIGTRAP ? 0 : WSTOPSIG(st));
        if (at_exit) break;
    }
    _exit(0);
}

int main(int argc, char **argv) {
    if (argc != 4) return 2;
    const unsigned us = (unsigned)atoi(argv[3]) * 1000;
    if (strcmp(argv[1], "kernel")) {
        FILE *f = fopen(argv[2], "w");
        if (!f) return 1;
        struct timespec t;
        clock_gettime(CLOCK_BOOTTIME, &t);      /* tgc_mono_ms */
        if (strcmp(argv[1], "old"))
            fprintf(f, TGC_CRASH_FMT, (int)getpid() + !strcmp(argv[1], "child"), (long long)t.tv_sec * 1000 + t.tv_nsec / 1000000);
        fputs("sig=11 pc=0x0 addr=0x0 lib=?\n", f);
        fclose(f);
        if (!strcmp(argv[1], "survives") || !strcmp(argv[1], "child")) for (;;) pause();
        usleep(us);
    } else {
        int p[2];
        char c;
        const pid_t me = getpid();
        if (pipe(p) < 0) return 1;
        prctl(PR_SET_PTRACER, PR_SET_PTRACER_ANY, 0, 0, 0);
        if (fork() == 0) hold_exit(me, p[1], us);
        close(p[1]);
        if (read(p[0], &c, 1) != 1) { fputs("dying: cannot trace\n", stderr); return 1; }
    }
    signal(SIGSEGV, SIG_DFL);
    raise(SIGSEGV);
    return 1;
}
