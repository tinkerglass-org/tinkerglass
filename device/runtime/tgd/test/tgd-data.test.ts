// Host tests for tgd built for the Goggles 2 data-only layout (TG_LAYOUT_DATA, zv900): versions under
// /data/tinkerglass, no /vendor writes, the build-gated G2 boot payload and SELinux switch, sessions
// pinned to TG_CURRENT_DIR and runcon, uninstall keeping the shared data tree.
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { device } from "../../../../host/core/src/contract.ts";
import { tmpDir } from "../../../../host/leftovers.ts";
import { linuxC } from "../../../../host/testing.ts";
import { FAKE_HUB, FAKE_LINK, buildHostTgd, fakeMem, MEM_G2 } from "./hostbuild.ts";
import {
  CACHE, REPO, makeRoot, withEnv, type Root, stage, tgd, read, ctl, triggerFiles, triggerPresent,
  remounts, session, exited, until, memWord, killUi, installArmed, withHealthy, describe, test,
} from "./tgd.fixture.ts";

const { before, after } = linuxC;
const TMP = tmpDir("tgd-data-"), TGD_G2 = join(TMP, "tgd");
before(() => buildHostTgd(REPO, TGD_G2, "zv900"));
after(() => rmSync(TMP, { recursive: true, force: true }));

const G2_BUILD = "10.00.81.84";
const G2_ADDR = MEM_G2;   // contract/firmware.json g2.selinux.builds[G2_BUILD].address

function g2Root(): Root {
  const r = makeRoot();
  r.bin = TGD_G2;
  r.layout = "data";
  writeFileSync(join(r.dir, "props/ro.dji.build.version"), G2_BUILD);
  writeFileSync(join(r.dir, "stock_age"), "60000\n");   // the stock UI is old: no settle wait in host tests
  fakeMem(r.dir, { [G2_ADDR]: 1 });
  return r;
}

const dataPath = (r: Root, p: string) => join(r.dir, "data/tinkerglass", p);
const currentLink = (r: Root) => readlinkSync(dataPath(r, "current"));
const modeOf = (r: Root, p: string) => statSync(dataPath(r, p)).mode & 0o777;
const starts = (r: Root) => read(r, "ui.log").split("\n").filter((l) => l.startsWith("start"));
const runconLines = (r: Root) => read(r, "runcon.log").split("\n").filter(Boolean);
const log = (r: Root) => read(r, "data/tinkerglass/log/tinkerglass.log");
function snapshot(dir: string): string {
  if (!existsSync(dir)) return "";
  const st = statSync(dir);
  if (!st.isDirectory()) return readFileSync(dir).toString("base64");
  return readdirSync(dir).sort().map((n) => `${n}:{${snapshot(join(dir, n))}}`).join(",");
}
async function stopSession(r: Root, c: ChildProcess) {
  assert.equal(tgd(r, "stop").ok, true);
  await exited(c);
}

describe("data layout", () => {
  test("commit installs under the data root, keeps modes and never touches /vendor", () => {
    const r = g2Root();
    const res = tgd(r, "commit", stage(r));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.ram, false);
    const cur = currentLink(r);
    assert.match(cur, /^v0\.1\.0-[0-9a-f]{8}$/);
    assert.equal(res.dir, cur);
    assert.equal(res.previous, null);
    assert.equal(read(r, `data/tinkerglass/${cur}/mods/demo/demo.so`), "demo 1");
    assert.equal(modeOf(r, `${cur}/bin/tgd`), 0o755);
    assert.equal(modeOf(r, `${cur}/lib/loader.so`), 0o644);
    assert.equal(modeOf(r, cur), 0o755, "version dirs stay 0755");
    assert.equal(modeOf(r, ""), 0o771, "the data root keeps its data-tree mode");
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")), "no /vendor tree");
    assert.equal(remounts(r), "", "no remounts");
    assert.ok(!existsSync(dataPath(r, "boot.rc")), "no published boot rc");
    const s = tgd(r, "status");
    assert.equal(s.layout, "data");
    assert.equal(s.installed, true);
    assert.equal(s.dir, cur);
    assert.equal(s.version, "0.1.0");
    assert.equal(s.boot_start_installed, true);
    assert.equal(s.vendor_ro, null);
    assert.equal(s.ram, false);
    assert.equal(s.usb, "off at boot start, not active now");
    assert.equal(s.tree, null);
    assert.deepEqual(s.other_versions, []);
    assert.equal(read(r, "data/tinkerglass/config/demo.conf"), "");
    for (const d of ["config", "data/demo", "state", "log", "run/display", "run/ui"])
      assert.ok(existsSync(dataPath(r, d)), d);
  });

  test("--ram is refused and leave-ram is a false no-op", () => {
    const r = g2Root();
    const res = tgd(r, "commit", stage(r), "--ram");
    assert.equal(res.ok, false);
    assert.match(String(res.error), /RAM.*data layout/i);
    assert.match(String(res.error), /Goggles 2/);
    assert.ok(!existsSync(dataPath(r, "current")));
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
    assert.equal(tgd(r, "arm").ok, false, "nothing installed: cannot arm");
    const leave = tgd(r, "leave-ram");
    assert.equal(leave.ok, true);
    assert.equal(leave.ram, false);
    assert.match(leave.line, /no RAM try was running/);
    assert.equal(tgd(r, "status").ram, false);
  });

  test("arm without an installed current fails and plants no trigger", () => {
    const r = g2Root();
    const arm = tgd(r, "arm");
    assert.equal(arm.ok, false);
    assert.match(String(arm.error), /not installed/);
    assert.match(String(arm.error), /no current bin\/tgd/);
    assert.ok(!existsSync(join(r.dir, CACHE, "UP_INFO_BLK_UP_TEST_SAVED_CMD")));
    assert.equal(tgd(r, "disarm").ok, true);
  });

  test("rollback and finalize keep config/data/state/log; uninstall prunes versions only", () => {
    const r = g2Root();
    assert.equal(tgd(r, "commit", stage(r, { version: "0.1.0" })).ok, true);
    const v1 = currentLink(r);
    const b = tgd(r, "commit", stage(r, { version: "0.2.0" }));
    assert.equal(b.previous, v1);
    const v2 = currentLink(r);
    assert.deepEqual(tgd(r, "status").other_versions, [v1]);
    writeFileSync(dataPath(r, "config/keep"), "c\n");
    writeFileSync(dataPath(r, "data/keep"), "d\n");
    writeFileSync(dataPath(r, "state/keep"), "s\n");
    writeFileSync(dataPath(r, "log/keep"), "l\n");
    assert.equal(tgd(r, "rollback").ok, true);
    assert.equal(currentLink(r), v1);
    assert.ok(!existsSync(dataPath(r, v2)), "the replaced version is pruned");
    assert.equal(read(r, "data/tinkerglass/config/keep"), "c\n");
    assert.equal(read(r, "data/tinkerglass/data/keep"), "d\n");
    assert.equal(read(r, "data/tinkerglass/state/keep"), "s\n");
    assert.equal(read(r, "data/tinkerglass/log/keep"), "l\n");
    assert.equal(tgd(r, "commit", stage(r, { version: "0.3.0" })).ok, true);
    assert.equal(tgd(r, "finalize").ok, true);
    assert.equal(read(r, "data/tinkerglass/config/keep"), "c\n");
    assert.equal(read(r, "data/tinkerglass/data/keep"), "d\n");

    assert.equal(tgd(r, "commit", stage(r, { version: "0.3.0", rc: false })).ok, true);
    assert.equal(tgd(r, "arm").ok, true, "arm works without a boot rc");
    assert.equal(triggerPresent(r), true);
    assert.equal(tgd(r, "uninstall").ok, true);
    assert.ok(!existsSync(dataPath(r, "current")));
    assert.ok(!existsSync(dataPath(r, "stage")));
    assert.ok(!existsSync(dataPath(r, "tmp")));
    assert.ok(!existsSync(dataPath(r, "run")));
    assert.equal(read(r, "data/tinkerglass/config/keep"), "c\n");
    assert.equal(read(r, "data/tinkerglass/data/keep"), "d\n");
    assert.equal(read(r, "data/tinkerglass/state/keep"), "s\n", "shared state stays");
    for (const gone of ["armed", "attempts", "build", "install_id"])
      assert.ok(!existsSync(dataPath(r, `state/${gone}`)), `state/${gone} cleared`);
    assert.equal(read(r, "data/tinkerglass/log/keep"), "l\n");
    assert.ok(existsSync(dataPath(r, "")), "data root kept while config/data stay");
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")), "still no /vendor tree");
    assert.deepEqual(triggerFiles(r), { tag: "", block: "" });
    const armAfter = tgd(r, "arm");
    assert.equal(armAfter.ok, false, "cannot arm without an installed current version");
    assert.match(String(armAfter.error), /not installed/);
    assert.deepEqual(triggerFiles(r), { tag: "", block: "" });
    assert.equal(tgd(r, "uninstall", "--purge").ok, true);
    assert.ok(!existsSync(dataPath(r, "")), "idle purge removes the data root");
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
  });

  test("uninstall from a version inside the data root copies itself out once", () => {
    const r = g2Root();
    const v = tgd(r, "commit", stage(r, { rc: false, binaries: { "bin/tgd": readFileSync(TGD_G2) } })).dir;
    const res = tgd(r, "uninstall", "--purge");
    assert.equal(res.ok, true, res.error);
    assert.ok(!existsSync(dataPath(r, String(v))));
    assert.ok(!existsSync(dataPath(r, "")));
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
  });

  test("uninstall --purge keeps a busy version and removes the rest of the data tree", () => {
    const r = g2Root();
    assert.equal(tgd(r, "commit", stage(r, { rc: false })).ok, true);
    const v = currentLink(r);
    writeFileSync(dataPath(r, "config/keep"), "c\n");
    writeFileSync(dataPath(r, "data/keep"), "d\n");
    writeFileSync(dataPath(r, "state/keep"), "s\n");
    writeFileSync(dataPath(r, "log/keep"), "l\n");
    const fd = openSync(dataPath(r, `${v}/index`), "r");
    try {
      const res = tgd(r, "uninstall", "--purge");
      assert.equal(res.ok, true, res.error);
      assert.equal(res.left, 1);
      assert.ok(existsSync(dataPath(r, v)), "busy version stays");
      for (const gone of ["config", "data", "state", "log"])
        assert.ok(!existsSync(dataPath(r, gone)), `${gone} purged`);
      assert.ok(existsSync(dataPath(r, "")), "root stays for the busy version");
    } finally { closeSync(fd); }
    assert.equal(tgd(r, "uninstall", "--purge").left, 0);
    assert.ok(!existsSync(dataPath(r, "")), "idle purge removes the shared root");
  });

  test("usb is off in the data layout and switch commands fail without touching boot.rc", () => {
    const r = g2Root();
    assert.equal(tgd(r, "commit", stage(r)).ok, true);
    const usb = tgd(r, "usb");
    assert.equal(usb.ok, true);
    assert.match(usb.line, /^USB mode off at boot start, not active now/);
    assert.deepEqual([usb.enabled, usb.active, usb.restart], [false, false, false]);
    for (const arg of ["switch", "off", "on", "enter"]) {
      const sw = tgd(r, "usb", arg);
      assert.equal(sw.ok, false, arg);
      assert.match(String(sw.error), /data layout/);
      assert.match(String(sw.error), /Goggles 2/);
    }
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
    assert.ok(!existsSync(join(r.dir, "props/ctl.loadrc")));
    assert.ok(!existsSync(join(r.dir, "props/sys.usb.config")));
  });

  test("the G2 boot trigger payload is dynamic, build-gated and ends with the marker", () => {
    const r = g2Root();
    assert.equal(tgd(r, "commit", stage(r, { rc: false })).ok, true);
    assert.equal(tgd(r, "arm").ok, true);
    const { tag, block } = triggerFiles(r);
    assert.ok(Buffer.byteLength(block) < 4096);
    assert.ok(!block.includes("\n"));
    assert.match(block, /^B=\$\(\/system\/bin\/getprop ro\.dji\.build\.version\); case "\$B" in /);
    assert.ok(block.indexOf("/cache/mute_sound") > block.indexOf("ro.dji.build.version"),
      "an unknown G2 build must not touch /cache before the build gate");
    assert.match(block, /\{ \/system\/bin\/setprop dji\.audio_service 0; \( : > \/tmp\/boot_music_play_done \) 2>\/dev\/null; \( : > \/cache\/mute_sound \) 2>\/dev\/null; TG_CURRENT_DIR=/);
    assert.match(block, /\/system\/bin\/getprop ro\.dji\.build\.version/);
    assert.match(block, /10\.00\.81\.84/);
    assert.ok(block.includes("10.00.81.84\\|*"), "accepts build|*");
    assert.match(block, /\/sbin\/busybox devmem 0x12c85b4 32/);
    assert.ok(block.includes("TG_CURRENT_DIR=/data/tinkerglass/current /data/tinkerglass/current/bin/tgd boot"));
    assert.doesNotMatch(block, /TG_LAYOUT=/);
    assert.ok(block.includes("} || { TG_CURRENT_DIR=/data/tinkerglass/current /data/tinkerglass/current/bin/tgd boot; }; elif"));
    assert.ok(block.includes("else { TG_CURRENT_DIR=/data/tinkerglass/current /data/tinkerglass/current/bin/tgd boot; }; fi"));
    assert.match(block, /: upgrade_test$/);
    assert.doesNotMatch(block, /ctl\.loadrc|\/vendor\//);
    assert.match(tag, new RegExp(`upgrade_tag:client_saved_cmd_size\\nvalue:0x${Buffer.byteLength(block).toString(16)}\\n`));
    assert.equal(triggerPresent(r), true);
    assert.equal(tgd(r, "disarm").ok, true);
    assert.deepEqual(triggerFiles(r), { tag: "", block: "" });

    // A foreign saved command is never overwritten or removed.
    const foreign = {
      tag: "upgrade_tag:client_saved_cmd_size\nvalue:0x1e\n",
      block: "upgrade_test -t loop --count 3\n",
    };
    mkdirSync(join(r.dir, CACHE), { recursive: true });
    writeFileSync(join(r.dir, CACHE, "upgrade_info"), foreign.tag);
    writeFileSync(join(r.dir, CACHE, "UP_INFO_BLK_UP_TEST_SAVED_CMD"), foreign.block);
    const arm = tgd(r, "arm");
    assert.equal(arm.ok, false);
    assert.match(String(arm.error), /saved command pending/);
    assert.deepEqual(triggerFiles(r), foreign);
    assert.equal(tgd(r, "disarm").ok, true);
    assert.deepEqual(triggerFiles(r), foreign);

    // An older payload of ours (marker + data paths/tgd) is replaced.
    const old = "TG_LAYOUT=data TG_CURRENT_DIR=/data/tinkerglass/current /data/tinkerglass/current/bin/tgd boot; : upgrade_test";
    writeFileSync(join(r.dir, CACHE, "upgrade_info"), `upgrade_tag:client_saved_cmd_size\nvalue:0x${old.length.toString(16)}\n`);
    writeFileSync(join(r.dir, CACHE, "UP_INFO_BLK_UP_TEST_SAVED_CMD"), old);
    assert.equal(tgd(r, "arm").ok, true);
    assert.notEqual(triggerFiles(r).block, old);
    assert.equal(triggerPresent(r), true);
  });

  test("an older G3 ctl.loadrc payload is foreign in the data layout and is left alone", () => {
    const r = g2Root();
    assert.equal(tgd(r, "commit", stage(r, { rc: false })).ok, true);
    const foreign = {
      tag: "upgrade_tag:client_saved_cmd_size\nvalue:0x8b\n",
      block: "/system/bin/setprop ctl.loadrc /vendor/tinkerglass/boot.rc; /system/bin/setprop dji.tinkerglass.boot 1; : upgrade_test",
    };
    mkdirSync(join(r.dir, CACHE), { recursive: true });
    writeFileSync(join(r.dir, CACHE, "upgrade_info"), `upgrade_tag:client_saved_cmd_size\nvalue:0x${foreign.block.length.toString(16)}\n`);
    writeFileSync(join(r.dir, CACHE, "UP_INFO_BLK_UP_TEST_SAVED_CMD"), foreign.block);
    const arm = tgd(r, "arm");
    assert.equal(arm.ok, false);
    assert.match(String(arm.error), /saved command pending/);
    assert.deepEqual(triggerFiles(r), { tag: read(r, `${CACHE}/upgrade_info`), block: foreign.block });
    assert.equal(tgd(r, "disarm").ok, true);
    assert.equal(triggerFiles(r).block, foreign.block, "disarm leaves DJI's saved command alone");
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
  });

  test("the next boot's trigger is planted again after the stock reader consumed it", async () => {
    const r = g2Root();
    installArmed(r);
    assert.equal(triggerPresent(r), true);
    rmSync(join(r.dir, CACHE, "UP_INFO_BLK_UP_TEST_SAVED_CMD"));
    writeFileSync(join(r.dir, CACHE, "upgrade_info"), "");
    const c = session(r, "boot");
    try {
      await until(() => triggerPresent(r), 2500);
    } finally {
      await stopSession(r, c).catch(async () => { c.kill("SIGTERM"); await exited(c); });
    }
  });

  test("session pins TG_CURRENT_DIR to the resolved version and uses dji.glasses_service", async () => {
    const r = g2Root();
    assert.equal(tgd(r, "commit", stage(r, { rc: false })).ok, true);
    const real = realpathSync(dataPath(r, "current"));
    const c = session(r, "start");
    try {
      await until(() => read(r, "ui.log").includes("start"));
      const line = starts(r)[0];
      assert.ok(line.includes(`current=${real}`), line);
      assert.ok(line.includes(`preload=${real}/lib/loader.so`), line);
      assert.ok(ctl(r).includes("dji.glasses_service 0"), ctl(r));
      assert.equal(read(r, "props/dji.glasses_service").trim(), "0");
      assert.doesNotMatch(ctl(r), /ctl\.(start|stop)/);
      const runcon = runconLines(r).pop() ?? "";
      assert.ok(runcon.includes("u:r:dji_glasses:s0 "), runcon);
      assert.ok(runcon.includes(`${r.dir}/system/bin/dji_glasses -g -f`), runcon);
    } finally {
      assert.equal(tgd(r, "stop").ok, true);
      await exited(c);
    }
    assert.ok(ctl(r).includes("dji.glasses_service 1"), ctl(r));
    assert.equal(read(r, "props/init.svc.dji_glasses").trim(), "running");
  });

  test("reload, respawn and switch keep TG_CURRENT_DIR and runcon", async () => {
    const r = g2Root();
    const bin = readFileSync(TGD_G2);
    assert.equal(tgd(r, "commit", stage(r, { rc: false, binaries: { "bin/tgd": bin } })).ok, true);
    const real1 = realpathSync(dataPath(r, "current"));
    const c = session(r, "start");
    try {
      await until(() => starts(r).length === 1);
      // reload: a fresh UI with the same resolved version
      writeFileSync(join(r.dir, "data/tinkerglass/run/reload.req"), "host\n");
      await until(() => starts(r).length === 2);
      // crash respawn: killed by hand, the supervisor starts another UI of the same version
      await until(() => read(r, "data/tinkerglass/run/session").includes("healthy=1"));
      killUi(r, "crash respawn");
      await until(() => starts(r).length === 3);
      // switch to a new version (same tgd binary: the supervisor stays)
      const v2 = tgd(r, "commit", stage(r, { version: "0.2.0", rc: false, binaries: { "bin/tgd": bin } }));
      assert.equal(v2.ok, true);
      const real2 = realpathSync(dataPath(r, "current"));
      assert.notEqual(real1, real2);
      writeFileSync(join(r.dir, "data/tinkerglass/run/switch.req"), "switch\n");
      await until(() => starts(r).length === 4);
      await until(() => log(r).includes(`switching to ${v2.dir}`));
      const lines = starts(r);
      assert.equal(lines.length, 4);
      assert.ok(lines[0].includes(`current=${real1}`), lines[0]);
      assert.ok(lines[1].includes(`current=${real1}`), lines[1]);
      assert.ok(lines[2].includes(`current=${real1}`), lines[2]);
      assert.ok(lines[3].includes(`current=${real2}`), lines[3]);
      for (const l of starts(r)) assert.ok(l.includes("preload=") && l.includes("/lib/loader.so"), l);
      const rc = runconLines(r);
      assert.ok(rc.length >= 4, rc.join("\n"));
      for (const l of rc) {
        assert.ok(l.startsWith("start u:r:dji_glasses:s0 "), l);
        assert.ok(l.includes(`${r.dir}/system/bin/dji_glasses -g -f`), l);
      }
    } finally {
      await stopSession(r, c).catch(async () => { c.kill("SIGTERM"); await exited(c); });
    }
  });

  test("a switch that changes tgd hand the session over: the new tgd pins the new version and uses runcon", async () => {
    const r = g2Root();
    assert.equal(tgd(r, "commit", stage(r, { rc: false })).ok, true);
    const real1 = realpathSync(dataPath(r, "current"));
    const c = session(r, "start");
    // the handover test's exit cleanup: the test stops the session itself below
    try {
      await until(() => starts(r).length === 1);
      // a different binary content (still the host tgd) makes tgd_changes() hand the session over
      const v2bin = Buffer.concat([readFileSync(TGD_G2), Buffer.from("\n")]);
      const v2 = tgd(r, "commit", stage(r, { version: "0.2.0", rc: false, binaries: { "bin/tgd": v2bin } }));
      assert.equal(v2.ok, true, v2.error);
      const real2 = realpathSync(dataPath(r, "current"));
      writeFileSync(join(r.dir, "data/tinkerglass/run/switch.req"), "switch\n");
      await until(() => log(r).includes("handing the session over"), 10000);
      await until(() => starts(r).length === 2, 10000);
      assert.ok(starts(r)[0].includes(`current=${real1}`), starts(r)[0]);
      assert.ok(starts(r)[1].includes(`current=${real2}`), starts(r)[1]);
      const rc = runconLines(r);
      assert.ok(rc.length >= 2, rc.join("\n"));
      for (const l of rc) assert.ok(l.startsWith("start u:r:dji_glasses:s0 ") && l.includes(`${r.dir}/system/bin/dji_glasses -g -f`), l);
      await until(() => read(r, "data/tinkerglass/run/session").includes("healthy=1"), 10000);
    } finally {
      await stopSession(r, c).catch(async () => { c.kill("SIGTERM"); await exited(c); });
    }
  });

  test("the data layout starts core.hub and does not start core.link (no USB mode)", async () => {
    const r = g2Root();
    assert.equal(tgd(r, "commit", stage(r, { rc: false, hub: FAKE_HUB, link: FAKE_LINK })).ok, true);
    const c = session(r, "start");
    try {
      await until(() => read(r, "ui.log").includes("start"));
      await until(() => log(r).includes("link not started"));
      await until(() => read(r, "hub.log").includes("start pid="));
    } finally {
      await stopSession(r, c).catch(async () => { c.kill("SIGTERM"); await exited(c); });
    }
    assert.equal(read(r, "link.log"), "", "no link process was started");
    assert.match(log(r), /link not started: the USB mode is not available in the data layout \(Goggles 2\)/);
    assert.doesNotMatch(log(r), /link started/);
  });

  test("boot switches the G2 SELinux word from enforce to permissive and starts without a boot rc", async () => {
    const r = g2Root();
    // A build suffix is accepted by the build gate.
    writeFileSync(join(r.dir, "props/ro.dji.build.version"), `${G2_BUILD}|suffix`);
    assert.equal(tgd(r, "commit", stage(r, { rc: false })).ok, true);
    assert.equal(tgd(r, "arm").ok, true);
    fakeMem(r.dir, { [G2_ADDR]: 1 });
    const c = session(r, "boot");
    try {
      await until(() => read(r, "ui.log").includes("start"));
    } finally {
      await stopSession(r, c).catch(async () => { c.kill("SIGTERM"); await exited(c); });
    }
    assert.equal(memWord(r, G2_ADDR), 0, "enforce word written to permissive");
    const l = log(r);
    assert.match(l, /SELinux permissive \(Goggles 2 selinux_enforcing at 0x12c85b4\)/);
    assert.ok(l.indexOf("SELinux permissive") < l.indexOf("starting dji_glasses"));
    assert.ok(read(r, "ui.log").includes(`current=${realpathSync(dataPath(r, "current"))}`));
  });

  test("boot accepts an already-permissive G2 kernel", async () => {
    const r = g2Root();
    assert.equal(tgd(r, "commit", stage(r, { rc: false })).ok, true);
    assert.equal(tgd(r, "arm").ok, true);
    fakeMem(r.dir, { [G2_ADDR]: 0 });
    const c = session(r, "boot");
    try {
      await until(() => read(r, "ui.log").includes("start"));
    } finally {
      await stopSession(r, c).catch(async () => { c.kill("SIGTERM"); await exited(c); });
    }
    assert.equal(memWord(r, G2_ADDR), 0);
    assert.match(log(r), /SELinux already permissive/);
  });

  test("boot works without the G3 bootmode node, as on Goggles 2", async () => {
    const r = g2Root();
    rmSync(join(r.dir, device.paths.bootmode), { force: true });
    assert.equal(tgd(r, "commit", stage(r, { rc: false })).ok, true);
    assert.equal(tgd(r, "arm").ok, true);
    const c = session(r, "boot");
    try {
      await until(() => read(r, "ui.log").includes("start"));
    } finally {
      await stopSession(r, c).catch(async () => { c.kill("SIGTERM"); await exited(c); });
    }
    assert.doesNotMatch(read(r, "data/tinkerglass/state/last_boot"), /skipped/);
    assert.match(read(r, "data/tinkerglass/state/last_boot"), /ok/);
  });

  test("a firmware build changed after commit is skipped before the SELinux switch", async () => {
    for (const [prop, value] of [["ro.dji.build.version", `${G2_BUILD}|changed`], ["ro.build.display.id", "other-build"]] as const) {
      const r = g2Root();
      assert.equal(tgd(r, "commit", stage(r, { rc: false })).ok, true);
      assert.equal(tgd(r, "arm").ok, true);
      writeFileSync(join(r.dir, `props/${prop}`), value);
      fakeMem(r.dir, { [G2_ADDR]: 1 });
      assert.equal(await exited(session(r, "boot")), 0);
      assert.equal(memWord(r, G2_ADDR), 1, `${prop}: nothing written to the G2 SELinux word`);
      assert.equal(read(r, "ui.log"), "", `${prop}: no modded UI`);
      assert.doesNotMatch(ctl(r), /dji\.glasses_service/, prop);
      assert.match(read(r, "data/tinkerglass/state/last_boot"), /build changed/);
      assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "0", `${prop}: attempts unchanged`);
      assert.equal(triggerPresent(r), false, "an update invalidates the arm");
      assert.doesNotMatch(log(r), /SELinux/);
    }
  });

  test("boot leaves another SELinux word or an unknown G2 build alone and falls back to stock", async () => {
    for (const [what, word, build, re] of [
      ["another SELinux word", 2, G2_BUILD, /not the contract value; left alone/],
      ["an unknown G2 build", 1, "10.00.67.17", /has no SELinux switch; left alone/],
    ] as const) {
      const r = g2Root();
      writeFileSync(join(r.dir, "props/ro.dji.build.version"), build);
      assert.equal(tgd(r, "commit", stage(r, { rc: false })).ok, true);
      assert.equal(tgd(r, "arm").ok, true);
      fakeMem(r.dir, { [G2_ADDR]: word });
      assert.equal(await exited(session(r, "boot")), 0, what);
      assert.equal(memWord(r, G2_ADDR), word, `${what}: nothing written`);
      assert.equal(read(r, "ui.log"), "", `${what}: no modded UI`);
      assert.doesNotMatch(ctl(r), /dji\.glasses_service/, what);
      assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "1", what);
      assert.match(read(r, "data/tinkerglass/state/last_boot"), /skipped: SELinux switch failed/, what);
      assert.equal(triggerPresent(r), true, `${what}: the next boot tries again`);
      assert.match(log(r), re, what);
      assert.match(log(r), /boot: SELinux switch failed, stock UI/, what);
    }
  });

  test("a missing /dev/mem leaves the boot alone and counts the failed start", async () => {
    const r = g2Root();
    assert.equal(tgd(r, "commit", stage(r, { rc: false })).ok, true);
    assert.equal(tgd(r, "arm").ok, true);
    rmSync(join(r.dir, "dev/mem"));
    assert.equal(await exited(session(r, "boot")), 0);
    assert.equal(read(r, "ui.log"), "");
    assert.doesNotMatch(ctl(r), /dji\.glasses_service/);
    assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "1");
    assert.match(read(r, "data/tinkerglass/state/last_boot"), /skipped: SELinux switch failed/);
    assert.equal(triggerPresent(r), true);
    assert.match(log(r), /cannot open \/dev\/mem/);
  });

  test("the BACK bypass on Goggles 2 uses button code 202", async () => {
    const r = g2Root();
    assert.equal(tgd(r, "commit", stage(r, { rc: false })).ok, true);
    assert.equal(tgd(r, "arm").ok, true);
    r.env.TG_TEST_KEY_HELD = "202";
    assert.equal(await exited(session(r, "boot")), 0);
    assert.equal(read(r, "ui.log"), "");
    assert.match(read(r, "data/tinkerglass/state/last_boot"), /bypassed/);
    assert.equal(triggerPresent(r), true);
    // the Goggles 3 BACK code is not a Goggles 2 bypass
    const r2 = g2Root();
    assert.equal(tgd(r2, "commit", stage(r2, { rc: false })).ok, true);
    assert.equal(tgd(r2, "arm").ok, true);
    r2.env.TG_TEST_KEY_HELD = String(device.keys.BACK.code);
    const c = session(r2, "boot");
    try {
      await until(() => read(r2, "ui.log").includes("start"));
    } finally {
      await stopSession(r2, c).catch(async () => { c.kill("SIGTERM"); await exited(c); });
    }
  });

  test("low space prunes idle versions in the data root without remounting, and keeps a busy one", async () => {
    const r = g2Root(), pad = { binaries: { menu: Buffer.alloc(200_000) } };
    const small = withEnv(r, { TG_TEST_VENDOR_BYTES: String(4 * 1024 * 1024 + 700_000) });
    const a = tgd(small, "commit", stage(r, { rc: false, ...pad }));
    assert.equal(a.ok, true, a.error);
    const fd = openSync(dataPath(r, `${a.dir}/index`), "r");
    try {
      const b = tgd(small, "commit", stage(r, { version: "0.2.0", rc: false, ...pad }));
      assert.equal(b.ok, true, b.error);
      await withHealthy(r, () => {
        // settle the update so the old version is no longer the rollback target
        const st = tgd(small, "settle", String(b.dir), String(b.install_id), "disarm");
        assert.equal(st.ok, true, st.error);
      });
      const fail = tgd(small, "commit", stage(r, { version: "0.3.0", rc: false, ...pad }));
      assert.equal(fail.ok, false);
      assert.match(String(fail.error), /not enough space/);
      assert.ok(existsSync(dataPath(r, String(a.dir))), "busy: kept");
      assert.equal(remounts(r), "", "no remounts on low space");
      assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
    } finally { closeSync(fd); }
    const c = tgd(small, "commit", stage(r, { version: "0.3.0", rc: false, ...pad }));
    assert.equal(c.ok, true, c.error);
    assert.ok(!existsSync(dataPath(r, String(a.dir))));
    assert.equal(remounts(r), "");
  });

  test("revert swaps back under the data root and leaves /vendor alone", () => {
    const r = g2Root();
    const a = tgd(r, "commit", stage(r, { version: "0.1.0", rc: false }));
    assert.equal(a.ok, true, a.error);
    const b = tgd(r, "commit", stage(r, { version: "0.2.0", rc: false }));
    assert.equal(b.ok, true, b.error);
    writeFileSync(dataPath(r, "config/keep"), "c\n");
    const rv = tgd(r, "revert", String(b.dir), String(b.install_id), String(a.dir));
    assert.equal(rv.ok, true, rv.error);
    assert.equal(currentLink(r), a.dir);
    assert.ok(!existsSync(dataPath(r, String(b.dir))));
    assert.equal(read(r, "data/tinkerglass/config/keep"), "c\n");
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
    assert.equal(remounts(r), "");
  });

  test("settle arm on the data layout arms boot start without a boot rc", async () => {
    const r = g2Root();
    const b = tgd(r, "commit", stage(r, { rc: false }));
    assert.equal(b.ok, true);
    const worker = session(r, "start");
    try {
      await until(() => read(r, "data/tinkerglass/run/session").includes("healthy=1"));
      const res = tgd(r, "settle", String(b.dir), String(b.install_id), "arm");
      assert.equal(res.ok, true, res.error);
      assert.equal(res.boot, "armed");
      assert.equal(triggerPresent(r), true);
    } finally {
      assert.equal(tgd(r, "stop").ok, true);
      await exited(worker);
    }
  });

  test("the /vendor tree is never touched by any data-layout operation", async () => {
    const r = g2Root();
    const before = snapshot(join(r.dir, "vendor"));
    const a = tgd(r, "commit", stage(r));
    assert.equal(a.ok, true, a.error);
    assert.equal(tgd(r, "status").ok, true);
    assert.equal(tgd(r, "arm").ok, true);
    assert.equal(tgd(r, "disarm").ok, true);
    const b = tgd(r, "commit", stage(r, { version: "0.2.0", rc: true }));
    assert.equal(b.ok, true, b.error);
    const worker = session(r, "start");
    try {
      await until(() => read(r, "data/tinkerglass/run/session").includes("healthy=1"));
    } finally {
      assert.equal(tgd(r, "stop").ok, true);
      await exited(worker);
    }
    assert.equal(tgd(r, "rollback").ok, true);
    assert.equal(tgd(r, "finalize").ok, true);
    assert.equal(tgd(r, "uninstall", "--purge").ok, true);
    assert.equal(snapshot(join(r.dir, "vendor")), before, "/vendor stayed byte for byte");
    assert.equal(remounts(r), "", "no remounts");
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
    assert.ok(!existsSync(join(r.dir, "props/ctl.loadrc")));
  });
});
