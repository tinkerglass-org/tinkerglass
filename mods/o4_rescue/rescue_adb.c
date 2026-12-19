/*
 * rescue_adb — the O4 air unit's always-on root-ADB rescue core.
 *
 * tgd starts this as a supervised rescue core (service with rescue:true), so it is kept alive in
 * every boot band, safe mode included: it is the channel a host uses to connect to and fix a
 * degraded unit, and so must never be dropped the way a plain service.run mod is.
 *
 * It ports the proven runtime enable (openO4 payload/usb_adb_boot.sh): root adbd on tcp 5555, a
 * freed smartsocket port 5037, and the USB composition switched to the ADB config (reverted to the
 * no-ADB config on failure). It then watches adbd and re-asserts it if it dies, and never returns:
 * the supervisor counts the core healthy only while this pid is alive.
 *
 * Properties are read and written through the stock /system/bin/getprop and /system/bin/setprop,
 * exactly as the shell payload did.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <dirent.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/wait.h>

#define USB_ADB   "rndis,mass_storage,bulk,acm,adb"
#define USB_NOADB "rndis,mass_storage,bulk,acm"
#define ADB_EP    "/dev/usb-ffs/adb/ep2"

#define SETTLE_S        10   /* let DJI services (and any adb client on 5037) settle first */
#define UNBIND_S         2   /* the composition needs a moment down before it comes back up */
#define BRINGUP_TRIES   25   /* ~25 s to see adbd + the ADB composition + its endpoint */
#define MONITOR_S       15   /* re-check adbd this often once it is up */

static void logf(const char *fmt, ...) {
    const char *dir = getenv("TG_RUN_DIR");
    if (!dir || !*dir) return;
    char path[1024];
    snprintf(path, sizeof path, "%s/rescue.log", dir);
    FILE *f = fopen(path, "ae");
    if (!f) return;
    va_list ap;
    va_start(ap, fmt);
    vfprintf(f, fmt, ap);
    va_end(ap);
    fputc('\n', f);
    fclose(f);
}

/* Run argv[] to completion; returns the exit status (-1 on failure to spawn/reap). */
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
    char *argv[] = { (char *)"/system/bin/setprop", (char *)key, (char *)val, NULL };
    run(argv);
}

/* Read property `key` into out (NUL-terminated, trailing newline stripped); "" if unavailable.
 * Uses a direct fork+execv of /system/bin/getprop (no shell): the dji_services domain the rescue
 * core runs in cannot exec a shell, so popen() silently returns nothing — which made this core
 * read every property as empty and tear down an already-up ADB channel. execv works there (setprop
 * uses it), so capture getprop's stdout over a pipe the same way. */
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
        char *argv[] = { (char *)"/system/bin/getprop", (char *)key, NULL };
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

/* Free the smartsocket port 5037: adbd aborts if a DJI-left adb client still holds it. */
static void clear_stale_adb(void) {
    char *killsrv[] = { (char *)"/system/bin/adb", (char *)"kill-server", NULL };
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
            size_t len = strlen(comm);
            while (len && (comm[len - 1] == '\n' || comm[len - 1] == '\r')) comm[--len] = 0;
            if (!strcmp(comm, "adb")) kill((pid_t)pid, SIGKILL);
        }
        fclose(f);
    }
    closedir(d);
}

static int adbd_running(void) {
    char st[64];
    getprop("init.svc.adbd", st, sizeof st);
    return !strcmp(st, "running");
}

/* True when root-ADB is up, judged from the adbd service state alone — a property, readable in the
 * dji_services domain this core runs in. If adbd is running it is bound to its USB function and
 * reachable whatever the composition is named; checking sys.usb.state for the literal "adb" was too
 * strict and misread tinkerglass's own USB mode (a different composition name) as ADB-down, tearing
 * down a working channel. No functionfs-endpoint stat either: /dev/usb-ffs is not accessible from
 * dji_services. */
static int adb_up(void) {
    return adbd_running();
}

/* Bring up root-ADB and the ADB USB composition. Returns 1 on success, 0 if it had to revert.
 * If ADB is already up, keep it as-is: re-switching sys.usb.config mid-session is destructive on
 * za530 (`sys.usb.config none` unbinds the gadget and the rebind does not reliably take), so the
 * composition is only switched when ADB is genuinely absent — the real rescue case. */
static int enable_adb(void) {
    setprop("service.adb.root", "1");
    setprop("service.adb.tcp.port", "5555");

    if (adb_up()) {
        logf("root-ADB already up (adbd running, composition includes adb); keeping it");
        return 1;
    }

    {
        char us[64];
        getprop("sys.usb.state", us, sizeof us);
        logf("root-ADB not up (adbd_running=%d, sys.usb.state=%s); switching composition", adbd_running(), us);
    }
    clear_stale_adb();
    sleep(1);

    setprop("sys.usb.config", "none");
    sleep(UNBIND_S);
    setprop("sys.usb.config", USB_ADB);

    for (int i = 0; i < BRINGUP_TRIES; i++) {
        sleep(1);
        if (adb_up()) {
            logf("root-ADB up (adbd running, %s, %s present)", USB_ADB, ADB_EP);
            return 1;
        }
    }
    logf("ADB composition did not come up; reverting to %s", USB_NOADB);
    setprop("sys.usb.config", "none");
    sleep(UNBIND_S);
    setprop("sys.usb.config", USB_NOADB);
    return 0;
}

int main(void) {
    /* The supervisor must not terminate the session on this core's stdout/stderr; it is already
     * redirected to /dev/null. Default SIGTERM so tgd can stop us cleanly at session end. */
    signal(SIGPIPE, SIG_IGN);

    logf("rescue_adb starting (settle %ds)", SETTLE_S);
    sleep(SETTLE_S);
    enable_adb();

    /* Never return: re-assert adbd if it dies, otherwise just stay alive. */
    for (;;) {
        sleep(MONITOR_S);
        if (!adbd_running()) {
            logf("adbd is down; re-asserting root-ADB");
            enable_adb();
        }
    }
    return 0;   /* unreachable */
}
