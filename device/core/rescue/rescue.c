/*
 * core.rescue: root ADB on an air unit whose boot start is armed (contract firmware.json rescue).
 *
 * tgd runs it like the hub and the link, in every session band, safe mode included: when a mod
 * keeps the unit from becoming healthy, this is the channel a host fixes it over. It enables root
 * adbd on USB only (no TCP port: root ADB must not reach a network), switches the USB composition to the ADB one only when adbd is not
 * running, and goes back to the plain composition when ADB does not come up. Then it watches adbd
 * and does the same again when it stops. It never returns: the session counts it healthy while it
 * runs.
 *
 * The session domain may not exec a shell (popen read every property as empty there), so
 * properties go through the stock getprop and setprop, run directly.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <dirent.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include "tgc.h"

#ifndef TG_RESCUE_USB_CONFIG_ADB
#error "core.rescue needs the platform's rescue values (contract firmware.json rescue)"
#endif

static int run(char *const argv[]) {
    pid_t pid = fork();
    if (pid < 0) return -1;
    if (pid == 0) {
        execv(argv[0], argv);
        _exit(127);
    }
    int st;
    if (waitpid(pid, &st, 0) != pid) return -1;
    return WIFEXITED(st) ? WEXITSTATUS(st) : -1;
}

static void setprop(const char *key, const char *val) {
    char *argv[] = { (char *)TG_RESCUE_SETPROP, (char *)key, (char *)val, NULL };
    run(argv);
}

/* The property's value, "" when it cannot be read. */
static void getprop(const char *key, char *out, size_t n) {
    out[0] = 0;
    int fds[2];
    if (pipe(fds) < 0) return;
    pid_t pid = fork();
    if (pid < 0) { close(fds[0]); close(fds[1]); return; }
    if (pid == 0) {
        close(fds[0]);
        dup2(fds[1], 1);
        close(fds[1]);
        char *argv[] = { (char *)TG_RESCUE_GETPROP, (char *)key, NULL };
        execv(argv[0], argv);
        _exit(127);
    }
    close(fds[1]);
    size_t off = 0;
    ssize_t r;
    while (off + 1 < n && (r = read(fds[0], out + off, n - 1 - off)) > 0) off += (size_t)r;
    out[off] = 0;
    close(fds[0]);
    int st;
    waitpid(pid, &st, 0);
    size_t len = strlen(out);
    while (len && (out[len - 1] == '\n' || out[len - 1] == '\r')) out[--len] = 0;
}

/* adbd aborts while an adb client DJI left behind holds the smartsocket port. */
static void clear_stale_adb(void) {
    char *killsrv[] = { (char *)TG_RESCUE_ADB, (char *)"kill-server", NULL };
    run(killsrv);
    DIR *d = opendir("/proc");
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d))) {
        char *end;
        long pid = strtol(e->d_name, &end, 10);
        if (*end || pid <= 0 || pid == getpid()) continue;
        char path[64], comm[64] = { 0 };
        snprintf(path, sizeof path, "/proc/%ld/comm", pid);
        FILE *f = fopen(path, "re");
        if (!f) continue;
        if (fgets(comm, sizeof comm, f)) {
            comm[strcspn(comm, "\r\n")] = 0;
            if (!strcmp(comm, "adb")) kill((pid_t)pid, SIGKILL);
        }
        fclose(f);
    }
    closedir(d);
}

/* ADB is up when adbd runs: it is then bound to its USB function whatever the composition is
 * called (sys.usb.state missed tinkerglass's own composition), and /dev/usb-ffs is not readable
 * from the session domain. */
static int adbd_running(void) {
    char st[64];
    getprop("init.svc.adbd", st, sizeof st);
    return !strcmp(st, "running");
}

/* 1 when ADB is up, 0 after going back to the plain composition. A composition switch while ADB
 * is up is never made: `sys.usb.config none` unbinds the gadget and the rebind does not reliably
 * take on this unit. */
static int enable_adb(void) {
    setprop("service.adb.root", "1");
    if (adbd_running()) {
        tgc_log('I', "rescue", "root ADB is up (adbd running); keeping it");
        return 1;
    }
    char us[64];
    getprop("sys.usb.state", us, sizeof us);
    tgc_log('W', "rescue", "root ADB is not up (sys.usb.state %s); switching to %s", us, TG_RESCUE_USB_CONFIG_ADB);
    clear_stale_adb();
    sleep(1);
    setprop("sys.usb.config", "none");
    sleep(TG_RESCUE_UNBIND_S);
    setprop("sys.usb.config", TG_RESCUE_USB_CONFIG_ADB);
    for (int i = 0; i < TG_RESCUE_BRINGUP_S; i++) {
        sleep(1);
        if (adbd_running()) {
            tgc_log('I', "rescue", "root ADB is up (%s)", TG_RESCUE_USB_CONFIG_ADB);
            return 1;
        }
    }
    tgc_log('E', "rescue", "ADB did not come up; back to %s", TG_RESCUE_USB_CONFIG_PLAIN);
    setprop("sys.usb.config", "none");
    sleep(TG_RESCUE_UNBIND_S);
    setprop("sys.usb.config", TG_RESCUE_USB_CONFIG_PLAIN);
    return 0;
}

int main(void) {
    signal(SIGPIPE, SIG_IGN);
    /* DJI's services, and an adb client on the smartsocket port, settle first */
    tgc_log('I', "rescue", "starting in %d s", TG_RESCUE_SETTLE_S);
    sleep(TG_RESCUE_SETTLE_S);
    enable_adb();
    for (;;) {
        sleep(TG_RESCUE_MONITOR_S);
        if (!adbd_running()) {
            tgc_log('W', "rescue", "adbd stopped; bringing root ADB back");
            enable_adb();
        }
    }
}
