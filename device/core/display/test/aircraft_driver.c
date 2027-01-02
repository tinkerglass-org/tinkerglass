/* aircraft.h: argv is the lease's line, how long to wait (ms) and, for no lease, the last one's line and its age (ms),
 * which counts as closing up to 1000. The line alone: prints who would have to go, and signals nobody. Else prints the result, the pid and how long it took.
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#include "../aircraft.h"

int main(int argc, char **argv) {
    pid_t pid = 0;
    int ms = 0;
    if (argc == 2) {
        printf("%d\n", (int)aircraft_holder(argv[1]));
        return 0;
    }
    if (argc != 3 && argc != 5) return 2;
    aircraft_last last = { 0, 0 };
    if (argc == 5) {
        aircraft_seen(&last, argv[3]);
        last.at -= atoi(argv[4]);
    }
    const int r = aircraft_clear(argv[1], &last, 1000, atoi(argv[2]), &pid, &ms);
    printf("%d %d %d\n", r, (int)pid, ms);
    return 0;
}
