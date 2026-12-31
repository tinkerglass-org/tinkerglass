/* aircraft.h: argv is the lease's line and how long to wait (ms). Prints the result, the pid and how long it took.
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#include "../aircraft.h"

int main(int argc, char **argv) {
    pid_t pid = 0;
    int ms = 0;
    if (argc != 3) return 2;
    const int r = aircraft_clear(argv[1], atoi(argv[2]), &pid, &ms);
    printf("%d %d %d\n", r, (int)pid, ms);
    return 0;
}
