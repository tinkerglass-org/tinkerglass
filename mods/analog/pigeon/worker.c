// SPDX-License-Identifier: AGPL-3.0-or-later
/* Offline pipeline and ARM Linux worker. Input signed discriminator bytes
 * on stdin, output PRW1 pairs on stdout. No hardware or file access. */
#include "transport.h"
#include <errno.h>
#include <unistd.h>
#include <string.h>
static pr_sender tx;
static int8_t in[92160];

static int send_pair(void *ctx, const uint8_t *p, unsigned n) {
    (void)ctx;
    while (n) {
        ssize_t sent = write(STDOUT_FILENO, p, n);
        if (sent < 0 && errno == EINTR) continue;
        if (sent <= 0) return -1;
        n -= (unsigned)sent;
        p += sent;
    }
    return 0;
}

int main(int argc, char **argv) {
    int invert = 0, batches = 0;
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--invert")) invert = 1;
        else if (!strcmp(argv[i], "--batches")) batches = 1;
        else return 2;
    }
    if (batches) pr_sender_init(&tx, invert, send_pair, NULL);
    else pr_init(&tx.encoder, invert, send_pair, NULL);
    unsigned used = 0;
    for (;;) {
        ssize_t got = read(STDIN_FILENO, in + used, sizeof in - used);
        if (got < 0 && errno == EINTR) continue;
        if (got < 0) return 3;
        if (!batches) {
            if (!got) return pr_flush(&tx.encoder) ? 4 : 0;
            if (pr_feed(&tx.encoder, in, (unsigned)got)) return 4;
            continue;
        }
        used += (unsigned)got;
        if (used == sizeof in || (!got && used)) {
            if (used % PR_CHUNK) return 5;
            if (pr_send(&tx, in, used)) return 4;
            used = 0;
        }
        if (!got) return 0;
    }
}
