/*
 * Which process runs a menu entry, for a reader that may not look at it (TG_FLAT: on the Goggles N3, which
 * stay enforcing, core.link is in the ADB shell's domain and may not even search a program's /proc/<pid>).
 *
 * core.menu locks one byte of the entry's file (contract files.app_lock) at the offset of the new process's
 * pid and leaves the descriptor open across its exec. A record lock belongs to that process alone: it
 * survives the exec, no child inherits it, and the kernel ends it with the process, however that dies. So
 * a pid found here is alive, and the one core.menu started for this entry. A program that closes
 * descriptors it did not open gives its lock up and is then seen as not running.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_APPLOCK_H
#define TG_APPLOCK_H

#include <fcntl.h>
#include <sys/types.h>
#include <unistd.h>

/* In the child, before its exec (only async-signal-safe calls). Failing is no reason not to start it. */
static inline void tg_applock_take(const char *path) {
    struct flock l = { .l_type = F_WRLCK, .l_whence = SEEK_SET, .l_start = getpid(), .l_len = 1 };
    int fd = open(path, O_RDWR | O_CREAT | O_NOFOLLOW, 0600);   /* not close-on-exec: closing it ends the lock */
    if (fd >= 0) (void)fcntl(fd, F_SETLK, &l);
}

/* A process with a lock at the offsets from..to (to 0: no end), 0 if there is none. */
static inline pid_t tg_applock_find(const char *path, pid_t from, pid_t to) {
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return 0;
    struct flock l = { .l_type = F_WRLCK, .l_whence = SEEK_SET, .l_start = from, .l_len = to ? to - from + 1 : 0 };
    int r = fcntl(fd, F_GETLK, &l);
    close(fd);
    return r == 0 && l.l_type != F_UNLCK && l.l_pid == (pid_t)l.l_start ? l.l_pid : 0;
}

#endif
