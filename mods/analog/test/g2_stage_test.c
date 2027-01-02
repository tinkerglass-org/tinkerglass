// SPDX-License-Identifier: AGPL-3.0-or-later
/* From an empty private test directory, without any radio or device access. */
#include <assert.h>
#include "../pigeon/stage.h"
#include "../gen/tg_analog_contract.h"
#undef TG_RECEIVER_LAYOUT
#define TG_RECEIVER_LAYOUT 2
#ifdef __APPLE__
#define st_mtim st_mtimespec
#endif
#define SERVICE_SETTINGS "test-settings.conf"
#include "../view/service.c"
#include "../view/settings.c"

static int checks, loads, restores, probes, quiet;
static volatile int stop;
const char *pigeon_stage_problem(void) { checks++; return pigeon_files_problem("receiver"); }
int radio_load(const char *hook, const volatile int *request) {
    (void)hook;
    assert(request == &stop);
    loads++;
    stop = 1; /* simulate a stop during loading, never start a real child */
    return -1;
}
int radio_hooked(void) { probes++; return 0; }
int radio_stock(int wait) { (void)wait; restores++; return 0; }
int gfsk_quiet(void) { quiet++; return 0; }
void gfsk_back(void) { quiet++; }

static int mount_ok(const char *text) {
    FILE *f = tmpfile();
    assert(f);
    fputs(text, f);
    rewind(f);
    int result = pigeon_mount_ok(f, "/work/receiver");
    fclose(f);
    return result;
}

static void request(const char *cmd) {
    stop = 0;
    checks = loads = restores = probes = quiet = 0;
    assert(put("analog.cmd", cmd) == 0);
    assert(service(".", "unused", "", &stop) == 1);
    assert(checks == 1 && !loads && !restores && !probes && !quiet);
    assert(access(SERVICE_RADIO, F_OK) < 0);
    char status[128];
    assert(get("analog.status", status, sizeof status) > 0 && strstr(status, "state=failed"));
}
#define GOOD "tmpfs /work/receiver tmpfs rw,nosuid,nodev 0 0\n"
int main(void) {
    assert(mount_ok("tmpfs /work tmpfs rw 0 0\n" GOOD));
    assert(!mount_ok("tmpfs /work tmpfs rw 0 0\n"));
    assert(!mount_ok("tmpfs /work/receiver tmpfs rw,noexec 0 0\n"));
    assert(!mount_ok("tmpfs /work/receiver tmpfs ro 0 0\n"));
    assert(!mount_ok("disk /work/receiver ext4 rw 0 0\n"));
    assert(!mount_ok(GOOD GOOD));
    assert(!mount_ok(GOOD "disk /work/receiver/sub ext4 rw 0 0\n"));
    assert(mount_ok(GOOD "disk /work/receiver-old ext4 rw 0 0\n"));
    const char *r1 = "set-mode analog band R ch 1 freq 5658\n";
    request(r1);
    assert(!mkdir("receiver", 0700));
    request("search common\n");
    const char *names[] = {"pigeon_ondevice.sh", "die_probe", "pigeon_adb", "pigeon_iq_tx",
        "normal_volatile.img", "cp_volatile.img", "info_volatile.img", "receiver.sha256"};
    for (int i = 0; i < 8; i++) {
        assert(pigeon_files_problem("receiver"));
        char p[128];
        snprintf(p, sizeof p, "receiver/%s", names[i]);
        assert(put(p, "fixture") == 0);
        if (i < 4) assert(!chmod(p, 0755));
    }
    assert(!pigeon_files_problem("receiver"));
    checks = loads = restores = probes = quiet = 0;
    assert(put("analog.cmd", r1) == 0);
    assert(service(".", "unused", "", &stop) == 0);
    assert(checks == 1 && loads == 1 && restores == 1);
    assert(access(SERVICE_RADIO, F_OK) < 0);
    assert(!mkdir("receiver/.incoming", 0700));
    request(r1);
    assert(!rmdir("receiver/.incoming"));
    assert(!chmod("receiver/die_probe", 0644));
    request(r1);
    assert(!chmod("receiver/die_probe", 0755));
    assert(!unlink("receiver/receiver.sha256"));
    assert(!symlink("info_volatile.img", "receiver/receiver.sha256"));
    request(r1);
    return 0;
}
