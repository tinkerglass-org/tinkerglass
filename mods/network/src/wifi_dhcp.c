// SPDX-License-Identifier: AGPL-3.0-or-later
/* udhcpc's script is this program itself, so the mod ships no shell script and sets the leased address with the
 * same code as ap. bound and renew set the leased address and record the lease (the holder renews it, wifi_join.c),
 * deconfig clears it, leasefail and nak change nothing. A renewal run (TG_DHCP_RENEWING set) keeps the address
 * through deconfig, and a lease for the address the interface has leaves it in place: connections on it survive. */
#define _GNU_SOURCE
#include <stdio.h>
#include <string.h>

#include "net_internal.h"

static int prefix_len(const char *mask) {
    int p = mask ? atoi(mask) : 0;
    return p > 0 && p <= 32 ? p : 24;
}

static void lease_record(const char *ifname, const char *ip) {
    char p[NET_PATH_MAX], b[128];
    const char *secs = getenv("lease");
    sys_run_path(p, sizeof p, DHCP_LEASE_FILE);
    int k = snprintf(b, sizeof b, "%s %s %ld %lld\n", ifname, ip, secs ? atol(secs) : 0L, sys_ms());
    if (k > 0 && (size_t)k < sizeof b) sys_write(p, 0644, b, (size_t)k);
}

int wifi_dhcp_event(int argc, char **argv) {
    if (argc < 2) return -1;
    const char *ev = argv[1];
    int set = !strcmp(ev, "bound") || !strcmp(ev, "renew");
    if (!set && strcmp(ev, "deconfig")) return !strcmp(ev, "leasefail") || !strcmp(ev, "nak") ? 0 : -1;
    const char *ifname = getenv("interface");
    if (!ifname || !*ifname) return 1;
    if (!set) {
        const char *renewing = getenv("TG_DHCP_RENEWING");
        return renewing && *renewing ? 0 : iface_flush(ifname, NULL, 0) ? 1 : 0;
    }
    const char *ip = getenv("ip");
    if (!ip || !*ip) return 1;
    char now[INET_ADDRSTRLEN];
    if (!wifi_dry_run() && iface_addr(ifname, now, sizeof now) == 0 && !strcmp(now, ip)) {
        lease_record(ifname, ip);
        return 0;
    }
    if (iface_flush(ifname, NULL, 0)) return 1;
    char cidr[64];
    snprintf(cidr, sizeof cidr, "%s/%d", ip, prefix_len(getenv("mask")));
    if (iface_add(ifname, cidr, NULL, 0)) return 1;
    lease_record(ifname, ip);
    return 0;
}
