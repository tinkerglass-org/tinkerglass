// SPDX-License-Identifier: AGPL-3.0-or-later
#include <poll.h>
#include <stdio.h>
#include <string.h>

#include "net_ask.h"

static volatile sig_atomic_t stop;
static void stopped(int sig) { (void)sig; stop = 1; }

int main(int argc, char **argv) {
    if (argc < 2) return 2;
    if (!strcmp(argv[1], "wanted")) {
        printf("wanted=%d\n", net_wanted());
    } else if (!strcmp(argv[1], "up")) {
        net_link_t l;
        stop = argc == 3 && !strcmp(argv[2], "cancelled");
        signal(SIGTERM, stopped);
        char err[300];
        int rc = net_ask_up(&stop, &l, err, sizeof err);
        if (rc) printf("rc=%d err=%s\n", rc, err);
        else printf("rc=0 link=%s mode=%s if=%s ip=%s changed=%d holder=%s\n", l.link, l.mode, l.ifname, l.ip, l.changed, l.holder);
    } else if (!strcmp(argv[1], "release") && argc == 3) {
        net_link_t l = { .changed = 1 };
        snprintf(l.holder, sizeof l.holder, "%s", argv[2]);
        printf("release=%d\n", net_ask_release(&l));
    } else if (!strcmp(argv[1], "held") && argc == 3) {
        net_link_t l = { .changed = 1 };
        snprintf(l.holder, sizeof l.holder, "%s", argv[2]);
        net_probe_t p;
        int r = 0;
        if (net_probe_start(&p) == 0) {
            while ((r = net_probe_step(&p, &l)) < 0) {
                struct pollfd pf = { net_probe_fd(&p), POLLIN, 0 };
                poll(&pf, 1, net_probe_wait_ms(&p));
            }
        }
        printf("held=%d\n", r);
    } else return 2;
    return 0;
}
