// The "would be denied at boot" report: parsing the kernel's AVC lines.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDenials } from "../src/selinux.ts";

// formats as the goggles' kernel prints them (dmesg and the blackbox kmsg copy)
const LINES = [
  '[   95.100000][  T334] 002: (logd.auditd) type=1400 audit(1.0:5): avc: denied { ioctl } for pid=2550 comm="tinkerglass_settin" path="/dev/input/event0" dev="devtmpfs" ino=1125 ioctlcmd=0x4590 scontext=u:r:dji_services:s0 tcontext=u:object_r:device:s0 tclass=chr_file permissive=1',
  '[   95.100100][  T334] 002: (logd.auditd) type=1400 audit(1.0:5): avc: denied { ioctl } for pid=2550 comm="tinkerglass_settin" path="/dev/input/event3" dev="devtmpfs" ino=26162 ioctlcmd=0x4590 scontext=u:r:dji_services:s0 tcontext=u:object_r:device:s0 tclass=chr_file permissive=1',
  '<36>[  120.403213][  T334] 002: (logd.auditd) type=1400 audit(2.0:6): avc: denied { getattr } for pid=2396 comm="tgd" path="/data/vendor/tinkerglass" dev="mmcblk0p22" ino=8210 scontext=u:r:dji_services:s0 tcontext=u:object_r:vendor_data_file:s0 tclass=dir permissive=1',
  '[   10.000000][  T334] 000: (logd.auditd) avc: denied { open } for pid=9 comm="dji_glasses" path="/vendor/x.so" scontext=u:r:dji_services:s0 tcontext=u:object_r:same_process_hal_file:s0 tclass=file permissive=1',
];

test("denials after the session start, one entry per process, permission, target and ioctl", () => {
  assert.deepEqual(parseDenials(LINES.join("\n"), 50), [
    "tgd: getattr vendor_data_file:dir",
    "tinkerglass_settin: ioctl device:chr_file ioctl 0x4590",
  ]);
});

test("nothing before the start counts; garbage is ignored", () => {
  assert.deepEqual(parseDenials(LINES.join("\n") + "\nnot an avc line\n", 200), []);
  assert.deepEqual(parseDenials("", 0), []);
});
