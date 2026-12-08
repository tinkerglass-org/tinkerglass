// SPDX-License-Identifier: AGPL-3.0-or-later
/* The interface: interface_prefix + digits with a wireless entry, or the one the driver brings when it is
 * loaded (with the board ini it reads at load). */
#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <unistd.h>

#include "net_internal.h"
#include "tg_contract.h"

#define RESET_MS 500

/* interface_prefix + digits, with a wireless entry: -1 for any other name, else its number */
static long wifi_number(const char *name) {
    size_t pl = strlen(TG_WIFI_INTERFACE_PREFIX);
    if (strncmp(name, TG_WIFI_INTERFACE_PREFIX, pl) || strlen(name) >= IFNAMSIZ || !isdigit((unsigned char)name[pl])) return -1;
    char *end, a[NET_PATH_MAX], b[NET_PATH_MAX];
    long num = strtol(name + pl, &end, 10);
    if (*end) return -1;
    sys_path(a, sizeof a, "/sys/class/net/%s/phy80211", name);
    sys_path(b, sizeof b, "/sys/class/net/%s/wireless", name);
    return access(a, F_OK) == 0 || access(b, F_OK) == 0 ? num : -1;
}

int iface_wifi(const char *ifname) { return wifi_number(ifname) >= 0; }

/* the lowest-numbered one */
int iface_find(char *out, size_t n) {
    char p[NET_PATH_MAX];
    sys_path(p, sizeof p, "/sys/class/net");
    DIR *d = opendir(p);
    if (!d) return -1;
    long best = -1;
    struct dirent *e;
    while ((e = readdir(d))) {
        long num = wifi_number(e->d_name);
        if (num >= 0 && (best < 0 || num < best)) {
            best = num;
            snprintf(out, n, "%s", e->d_name);
        }
    }
    closedir(d);
    return best < 0 ? -1 : 0;
}

/* Created once from board_ini_source, complete or not at all; DJI's own is never replaced: link() fails where
 * dji_network created it meanwhile, where rename() would overwrite it. The directory is DJI's: never created. */
static int board_ini(char *err, size_t n) {
    static char buf[32768];
    char dst[NET_PATH_MAX], src[NET_PATH_MAX];
    sys_path(dst, sizeof dst, "%s", TG_WIFI_BOARD_INI);
    if (access(dst, F_OK) == 0) return 0;
    sys_path(src, sizeof src, "%s", TG_WIFI_BOARD_INI_SOURCE);
    int len = sys_read(src, buf, sizeof buf);
    if (len < 0) return net_fail(err, n, "no %s to copy to %s: %s", TG_WIFI_BOARD_INI_SOURCE, TG_WIFI_BOARD_INI, strerror(errno));
    if (len == 0 || (size_t)len == sizeof buf - 1) return net_fail(err, n, "cannot read %s", TG_WIFI_BOARD_INI_SOURCE);
    if (sys_publish(dst, 0644, buf, (size_t)len, 1) < 0 && errno != EEXIST)
        return net_fail(err, n, "cannot write %s: %s", TG_WIFI_BOARD_INI, strerror(errno));
    return 0;
}

static int module_loaded(const char *name) {
    char p[NET_PATH_MAX];
    sys_path(p, sizeof p, "/sys/module/%s", name);
    return access(p, F_OK) == 0;
}

static int load_driver(char *err, size_t n) {
    if (module_loaded(TG_WIFI_MODULE_NAME)) return 0;
    if (!module_loaded(TG_WIFI_MODULE_DEP_NAME)) {
        const char *dep[] = { TG_WIFI_INSMOD, TG_WIFI_MODULE_DEP, NULL };
        if (sys_step("loading " TG_WIFI_MODULE_DEP_NAME, dep, TG_WIFI_CMD_MS, err, n)) return -1;
    }
    const char *drv[] = { TG_WIFI_INSMOD, TG_WIFI_MODULE, NULL };
    return sys_step("loading " TG_WIFI_MODULE_NAME, drv, TG_WIFI_IFACE_WAIT_MS, err, n);
}

static int wait_iface(char *out, size_t n, char *err, size_t en) {
    long long end = sys_ms() + TG_WIFI_IFACE_WAIT_MS;
    while (iface_find(out, n) < 0) {
        if (sys_ms() >= end)
            return net_fail(err, en, "no %s* interface within %d s of loading %s (kernel log: dmesg | grep sprd-wlan)",
                             TG_WIFI_INTERFACE_PREFIX, TG_WIFI_IFACE_WAIT_MS / 1000, TG_WIFI_MODULE_NAME);
        if (sys_nap(100)) return net_fail(err, en, "interrupted");
    }
    return 0;
}

int iface_bring(char *out, size_t n, char *err, size_t en) {
    if (iface_find(out, n) == 0) return 0;
    if (board_ini(err, en) || load_driver(err, en)) return -1;
    if (wifi_dry_run()) {
        snprintf(out, n, "%s0", TG_WIFI_INTERFACE_PREFIX);
        return 0;
    }
    return wait_iface(out, n, err, en);
}

int iface_addr(const char *ifname, char *out, size_t n) {
    int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (s < 0) return -1;
    struct ifreq ifr;
    memset(&ifr, 0, sizeof ifr);
    snprintf(ifr.ifr_name, sizeof ifr.ifr_name, "%s", ifname);
    int rc = ioctl(s, SIOCGIFADDR, &ifr);
    close(s);
    if (rc < 0) return -1;
    const struct sockaddr_in *a = (const struct sockaddr_in *)&ifr.ifr_addr;
    return inet_ntop(AF_INET, &a->sin_addr, out, (socklen_t)n) ? 0 : -1;
}

int iface_flush(const char *ifname, char *err, size_t n) {
    const char *argv[] = { TG_WIFI_IP, "addr", "flush", "dev", ifname, NULL };
    return sys_step("clearing the interface address", argv, TG_WIFI_CMD_MS, err, n);
}

int iface_add(const char *ifname, const char *cidr, char *err, size_t n) {
    const char *argv[] = { TG_WIFI_IP, "addr", "add", cidr, "dev", ifname, NULL };
    return sys_step("setting the interface address", argv, TG_WIFI_CMD_MS, err, n);
}

int iface_up(const char *ifname, char *err, size_t n) {
    const char *argv[] = { TG_WIFI_IP, "link", "set", ifname, "up", NULL };
    return sys_step("bringing the interface up", argv, TG_WIFI_CMD_MS, err, n);
}

/* the prefix length of its IPv4 address, or -1 */
int iface_prefix(const char *ifname) {
    int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (s < 0) return -1;
    struct ifreq ifr;
    memset(&ifr, 0, sizeof ifr);
    snprintf(ifr.ifr_name, sizeof ifr.ifr_name, "%s", ifname);
    int rc = ioctl(s, SIOCGIFNETMASK, &ifr);
    close(s);
    if (rc < 0) return -1;
    return __builtin_popcount(((const struct sockaddr_in *)&ifr.ifr_netmask)->sin_addr.s_addr);
}

/* no address, link down; best effort */
void iface_reset(const char *ifname) {
    const char *flush[] = { TG_WIFI_IP, "addr", "flush", "dev", ifname, NULL };
    const char *down[] = { TG_WIFI_IP, "link", "set", ifname, "down", NULL };
    sys_run(flush, RESET_MS, NULL, 0);
    sys_run(down, RESET_MS, NULL, 0);
}
