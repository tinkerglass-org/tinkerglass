// SPDX-License-Identifier: AGPL-3.0-or-later
/* Programs that ask whether a session runs (tgc_session_running), for the tests of a start beside them.
 *   asks loop         asks all the time, until it is killed
 *   asks slow <ms>    one question whose process is not scheduled for <ms> while it has the lock; waits for a session to let go first */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <sys/file.h>

#include "tgc.h"

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "loop")) for (;;) tgc_session_running();
    if (argc != 3 || strcmp(argv[1], "slow")) return 2;
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_RUN, "session.lock");
    const int fd = open(p, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (fd < 0) return 1;
    puts("asking");
    fflush(stdout);
    if (flock(fd, LOCK_SH) < 0) return 1;
    puts("asked");
    fflush(stdout);
    tgc_sleep_ms(atoi(argv[2]));
    return 0;
}
