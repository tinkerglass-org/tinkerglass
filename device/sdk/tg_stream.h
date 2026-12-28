/*
 * tg_stream.h — a mod's side of a link stream (docs/architecture.md, "Streams"). A host client
 * opens a stream to the mod on its connection to the goggles (StreamOpen with the mod's id: over a
 * link interface of the USB mode or ADB); core.link connects to the mod's socket in its run dir
 * (TG_FILE_STREAM_SOCKET) and relays the bytes as they come, both ways, without a header of its
 * own. The mod sees a connected socket. It ends when either side closes it or the client's
 * connection ends: the other side sees EOF at once. One client or several is the mod's choice:
 * accept again for the next.
 *
 * The Goggles N3 stay enforcing, and their policy lets the mod connect to core.link (which runs in
 * the ADB shell's domain there), not core.link to the mod. So in a build for them (TG_FLAT) the mod
 * reads a named pipe (TG_FILE_STREAM_PIPE), core.link writes the name of a socket of its own into it
 * for each stream, and tg_stream_accept connects there. A mod's code is the same; only its accept has
 * to come within limits.link_stream_open_ms, as no accept queue holds the stream until then.
 *
 * Read what arrives without delay: core.link never waits for a mod, it holds what the socket
 * buffer takes (limits.link_stream_buffer) and drops the stream when that is full. The N3 grant a
 * quarter of that buffer, so there it waits, but no longer than limits.link_stream_stall_ms. Write with
 * MSG_NOSIGNAL (or ignore SIGPIPE): a stream that ended is EPIPE, not a signal.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_STREAM_H
#define TG_STREAM_H

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include "tg_contract.h"

#ifdef TG_FLAT
#define TG_STREAM_FILE TG_FILE_STREAM_PIPE
#else
#define TG_STREAM_FILE TG_FILE_STREAM_SOCKET
#endif

/* run/<mod>/<TG_STREAM_FILE>: under $TG_RUN_ROOT (core.menu sets it for apps) or the contract's run dir */
static inline int tg_stream_path(const char *mod, char *out, size_t n) {
    const char *root = getenv("TG_RUN_ROOT");
    int r = snprintf(out, n, "%s/%s/%s", root && *root ? root : TG_PATH_RUN, mod, TG_STREAM_FILE);
    return r > 0 && (size_t)r < n ? 0 : -1;
}

#ifdef TG_FLAT

/* What core.link writes into the pipe for one stream: the name of an abstract socket, the rest zero.
 * One write and one read each, so a record is never seen in part. */
#define TG_STREAM_NAME 64

/* An abstract socket's address (nothing on disk); returns its length. */
static inline socklen_t tg_stream_address(const char *name, struct sockaddr_un *a) {
    size_t n = strnlen(name, TG_STREAM_NAME);
    memset(a, 0, sizeof *a);
    a->sun_family = AF_UNIX;
    memcpy(a->sun_path + 1, name, n);
    return (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + n);
}

/* Offer streams for `mod` (a pipe an earlier run left is replaced). A descriptor to poll for the next
 * stream (POLLIN) and to accept it on, close-on-exec, or -1 with errno. */
static inline int tg_stream_listen(const char *mod) {
    char path[256];
    if (tg_stream_path(mod, path, sizeof path) < 0) { errno = ENAMETOOLONG; return -1; }
    unlink(path);
    if (mkfifo(path, 0600) < 0) return -1;
    return open(path, O_RDWR | O_NONBLOCK | O_CLOEXEC);   /* a writer, too: no EOF between two clients */
}

/* The next stream on `fd` (tg_stream_listen's): its socket (blocking, close-on-exec), or -1 with
 * errno, ETIMEDOUT after timeout_ms (< 0: wait for ever), EINTR when a signal came first (a mod's
 * SIGTERM handler then gets to stop it). */
static inline int tg_stream_accept(int fd, int timeout_ms) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    int64_t end = t.tv_sec * 1000LL + t.tv_nsec / 1000000 + timeout_ms;
    for (;;) {
        clock_gettime(CLOCK_MONOTONIC, &t);
        int64_t left = end - (t.tv_sec * 1000LL + t.tv_nsec / 1000000);
        struct pollfd p = { fd, POLLIN, 0 };
        int r = poll(&p, 1, timeout_ms < 0 ? -1 : left > 0 ? (int)left : 0);
        if (r == 0) errno = ETIMEDOUT;
        if (r <= 0) return -1;
        char name[TG_STREAM_NAME];
        ssize_t n = read(fd, name, sizeof name);
        if (n < 0 && errno != EAGAIN && errno != EINTR) return -1;
        if (n != (ssize_t)sizeof name) continue;
        struct sockaddr_un a;
        socklen_t al = tg_stream_address(name, &a);
        int c = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if (c < 0) return -1;
        if (connect(c, (struct sockaddr *)&a, al) == 0) return c;
        int e = errno;
        close(c);
        if (e != ECONNREFUSED) { errno = e; return -1; }   /* refused: a client that gave up meanwhile. The next one */
    }
}

#else

/* Offer streams for `mod` (a socket an earlier run left is replaced). The listening socket
 * (close-on-exec), or -1 with errno. */
static inline int tg_stream_listen(const char *mod) {
    struct sockaddr_un a;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    if (tg_stream_path(mod, a.sun_path, sizeof a.sun_path) < 0) { errno = ENAMETOOLONG; return -1; }
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    unlink(a.sun_path);
    if (bind(fd, (struct sockaddr *)&a, sizeof a) < 0 || listen(fd, 4) < 0) {
        int e = errno;
        close(fd);
        errno = e;
        return -1;
    }
    return fd;
}

/* The next stream on `fd` (tg_stream_listen's): its socket (blocking, close-on-exec), or -1 with
 * errno, ETIMEDOUT after timeout_ms (< 0: wait for ever), EINTR when a signal came first (a mod's
 * SIGTERM handler then gets to stop it). */
static inline int tg_stream_accept(int fd, int timeout_ms) {
    struct pollfd p = { fd, POLLIN, 0 };
    int r = poll(&p, 1, timeout_ms);
    if (r == 0) errno = ETIMEDOUT;
    if (r <= 0) return -1;
    int c;
    do c = accept(fd, NULL, NULL); while (c < 0 && errno == EINTR);
    if (c >= 0) fcntl(c, F_SETFD, FD_CLOEXEC);
    return c;
}

#endif /* TG_FLAT */

#endif
