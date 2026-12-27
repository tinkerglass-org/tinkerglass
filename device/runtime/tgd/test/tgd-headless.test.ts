// tgd built for a headless platform (the O4 Air Unit, TG_HEADLESS from its contract header): the
// session runs core processes and services only and never touches a stock UI.
// Run: pnpm test (or tsx --test device/runtime/tgd/test/tgd-headless.test.ts)
import "./headless-platform.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { firmwareInfo } from "../../../../host/core/src/contract.ts";
import firmware from "../../../../contract/firmware.json" with { type: "json" };
import { FAKE_LINK, fakeMem } from "./hostbuild.ts";
import { PLATFORM, makeRoot, plantStanza, stage, tgd, read, ctl, until, session, exited, installArmed, withEnv, triggerFiles, triggerPresent, describe, test } from "./tgd.fixture.ts";

const SVC = [
  "#!/bin/sh",
  "mkdir -p \"$TG_RUN_DIR\"",
  "echo $$ > \"$TG_RUN_DIR/pid\"",
  "printf '%s %s\\n' \"$TG_MOD_ID\" \"$TG_RUN_DIR\" >> \"$TG_RUN_DIR/started\"",
  "trap 'printf stopped > \"$TG_RUN_DIR/stopped\"; exit 0' TERM",
  "while true; do sleep 1; done",
  "",
].join("\n");

const sessionText = (r: Parameters<typeof tgd>[0]) => String((tgd(r, "status").session as { text: unknown }).text);
const healthy = (r: Parameters<typeof tgd>[0]) => / ui 0, healthy, /.test(sessionText(r));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("headless session (za530)", () => {
  test("the build is the O4's", () => {
    assert.equal(PLATFORM, "za530");
    assert.equal(firmwareInfo(null, PLATFORM).headless, true);
  });

  test("starts, becomes healthy, settles and stops without touching dji_glasses", async () => {
    const r = makeRoot();
    const c = tgd(r, "commit", stage(r, { link: FAKE_LINK }));
    assert.equal(c.ok, true, c.error);
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => healthy(r));
    assert.match(read(r, "data/tinkerglass/run/health"), /^pid=\d+ loaded=0 expected=0 frames=-1 t=\d+ headless=1$/m);
    assert.equal(read(r, "ui.log"), "", "never spawns dji_glasses");
    assert.match(read(r, "link.log"), /^start pid=\d+ dir=/m, "the link runs");
    const settle = tgd(r, "settle", String(c.dir), String(c.install_id), "disarm");
    assert.equal(settle.ok, true, `a headless session (ui=0) is healthy for settle: ${settle.error}`);
    const stop = tgd(r, "stop");
    assert.deepEqual([stop.ok, stop.line], [true, "stopped"], "no stock UI to come back");
    assert.doesNotMatch(ctl(r), /dji_glasses/, "stop never starts or stops the stock UI");
  });

  test("the USB mode is off at boot unless set on (usb_mode false)", () => {
    const r = makeRoot();
    assert.equal(tgd(r, "commit", stage(r, { link: FAKE_LINK })).ok, true);
    assert.match(String(tgd(r, "status").usb), /^off at boot start/);
    assert.equal(tgd(r, "usb", "on").ok, true);
    assert.equal(read(r, "data/tinkerglass/state/usb_mode"), "on\n", "on is written: no file means off here");
    assert.match(String(tgd(r, "status").usb), /^on at boot start/);
    assert.equal(tgd(r, "usb", "off").ok, true);
    assert.match(String(tgd(r, "status").usb), /^off at boot start/);
  });

  // without a persistent install (persistent_install false) the O4 has no boot start at all
  const noBootStart = !firmwareInfo(null, "za530").persistentInstall;

  if (noBootStart) test("arming is refused; disarm, the kill switch and a disarming settle still work", async () => {
    const r = makeRoot();
    const armed = () => existsSync(join(r.dir, "data/tinkerglass/state/armed"));
    const c = tgd(r, "commit", stage(r, { link: FAKE_LINK }));
    assert.equal(c.ok, true, c.error);
    const a = tgd(r, "arm");
    assert.equal(a.ok, false);
    assert.match(String(a.error), /boot start is not available on this platform: it has no persistent install/);
    assert.equal(armed(), false);
    writeFileSync(join(r.dir, "data/tinkerglass/state/armed"), "armed\n");   // a leftover from earlier state
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => healthy(r));
    const receipt = read(r, "data/tinkerglass/state/install_id");
    const s = tgd(r, "settle", String(c.dir), String(c.install_id), "arm");
    assert.equal(s.ok, false);
    assert.match(String(s.error), /boot start is not available on this platform/);
    assert.equal(read(r, "data/tinkerglass/state/install_id"), receipt, "refused before the receipt changed");
    assert.equal(tgd(r, "settle", String(c.dir), String(c.install_id), "disarm").ok, true);
    assert.equal(armed(), false, "the disarming settle removed the leftover flag");
    writeFileSync(join(r.dir, "data/tinkerglass/state/armed"), "armed\n");
    assert.equal(tgd(r, "safe", "on").ok, true);
    assert.equal(tgd(r, "safe", "off").ok, true);
    assert.equal(tgd(r, "disarm").ok, true);
    assert.equal(armed(), false);
    assert.equal(tgd(r, "stop").ok, true);
    assert.equal(tgd(r, "commit", stage(r, { version: "0.2.0", link: FAKE_LINK }), "--ram").ok, true);
    assert.match(String(tgd(r, "arm").error), /boot start is not available on this platform/, "the platform's reason, also over a RAM install");
  });

  if (noBootStart) test("a leftover armed flag starts no session at power-on", async () => {
    const r = makeRoot();
    fakeMem(r.dir, { [Number(firmwareInfo(null, "za530").selinuxState![0])]: 0x01000100 });
    assert.equal(tgd(r, "commit", stage(r, { link: FAKE_LINK })).ok, true);
    writeFileSync(join(r.dir, "data/tinkerglass/state/armed"), "armed\n");
    await exited(session(r, "boot"));
    assert.equal(healthy(r), false, "no session");
    assert.equal(read(r, "data/tinkerglass/state/last_boot"), "", "the boot never got as far as a verdict");
    assert.doesNotMatch(read(r, "link.log"), /^start /m, "nothing of the session ran");
    assert.match(read(r, "data/tinkerglass/log/tinkerglass.log"), /boot: boot start is not available here; a leftover armed flag is ignored/);
    assert.deepEqual(triggerFiles(r), { tag: "", block: "" });
  });

  // where boot start exists: the bypass key is the platform's (on this build the header check in
  // platform-za530.test.ts covers TG_BYPASS_KEY_CODE)
  if (!noBootStart) test("a boot honours the platform's bypass key (200), not BACK", async () => {
    const r = makeRoot();
    fakeMem(r.dir, { [Number(firmwareInfo(null, "za530").selinuxState![0])]: 0x01000100 });   // enforcing; the boot switch flips it
    plantStanza(r, firmware.platforms.za530.boot_stanza);   // arming needs it here
    installArmed(r);
    await exited(session(withEnv(r, { TG_TEST_KEY_HELD: "200" }), "boot"));
    assert.match(read(r, "data/tinkerglass/state/last_boot"), /bypassed: button at power-on/, "key 200 bypasses");
    // BACK is not this unit's bypass key: the boot goes on and runs the headless session
    const b = session(withEnv(r, { TG_TEST_KEY_HELD: "158" }), "boot");
    await until(() => healthy(r));
    assert.doesNotMatch(read(r, "data/tinkerglass/state/last_boot"), /bypassed/, "key 158 did not bypass");
    assert.equal(tgd(r, "stop").ok, true);
    await exited(b);
    assert.doesNotMatch(ctl(r), /dji_glasses/);
  });

  test("a leftover armed flag makes a start or reload plant no /cache boot trigger on the O4", async () => {
    // The O4 never uses the /cache/upgrade_test trigger: without a persistent install there is no
    // boot start at all; with one (#249) boot start is the /vendor init stanza. Either way a stale
    // armed flag from earlier state must not make a RAM start plant the Goggles 3 trigger.
    const r = makeRoot();
    assert.equal(tgd(r, "commit", stage(r, { services: { demo_svc: SVC } })).ok, true);
    writeFileSync(join(r.dir, "data/tinkerglass/state/armed"), "armed\n");
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => healthy(r));
    assert.deepEqual(triggerFiles(r), { tag: "", block: "" }, "start planted nothing in the cache trigger dir");
    assert.equal(triggerPresent(r), false, "no /cache boot trigger is present");
    if (!firmwareInfo(null, "za530").persistentInstall)   // no boot start here: the flag is ignored, once
      assert.match(read(r, "data/tinkerglass/log/tinkerglass.log"), /a leftover armed flag is ignored/);
    writeFileSync(join(r.dir, "data/tinkerglass/run/reload.req"), "host\n");
    await until(() => read(r, "data/tinkerglass/run/demo_svc/started").trim().split("\n").length === 2);
    await until(() => healthy(r));
    assert.deepEqual(triggerFiles(r), { tag: "", block: "" }, "reload planted nothing either");
    assert.equal(tgd(r, "stop").ok, true);
  });

  test("a supervised service gets its mod paths and stops with the session", async () => {
    const r = makeRoot();
    assert.equal(tgd(r, "commit", stage(r, { services: { demo_svc: SVC } })).ok, true);
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => existsSync(join(r.dir, "data/tinkerglass/run/demo_svc/started")));
    await until(() => healthy(r));
    assert.match(read(r, "data/tinkerglass/run/demo_svc/started").trim(), /^demo_svc .*\/run\/demo_svc$/);
    assert.equal(tgd(r, "stop").ok, true);
    await until(() => read(r, "data/tinkerglass/run/demo_svc/stopped") === "stopped");
  });

  test("a reload restarts the services from the index", async () => {
    const r = makeRoot();
    assert.equal(tgd(r, "commit", stage(r, { services: { demo_svc: SVC } })).ok, true);
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => healthy(r));
    const first = Number(read(r, "data/tinkerglass/run/demo_svc/pid"));
    writeFileSync(join(r.dir, "data/tinkerglass/run/reload.req"), "host\n");
    await until(() => read(r, "data/tinkerglass/run/demo_svc/started").trim().split("\n").length === 2);
    await until(() => healthy(r));
    assert.notEqual(Number(read(r, "data/tinkerglass/run/demo_svc/pid")), first);
    assert.equal(alive(first), false);
    assert.equal(tgd(r, "stop").ok, true);
  });

  test("a reload whose index cannot be read keeps the services running and reports no false health", async () => {
    const r = makeRoot();
    const c = tgd(r, "commit", stage(r, { services: { demo_svc: SVC } }));
    assert.equal(c.ok, true);
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => healthy(r));
    const pid = Number(read(r, "data/tinkerglass/run/demo_svc/pid"));
    const index = join(r.dir, "vendor/tinkerglass", String(c.dir), "index");
    const good = readFileSync(index, "utf8");
    writeFileSync(index, "not an index\n");
    try {
      writeFileSync(join(r.dir, "data/tinkerglass/run/reload.req"), "host\n");
      await until(() => /reload: cannot read the index .*; the session keeps running/.test(read(r, "data/tinkerglass/log/tinkerglass.log")));
      assert.equal(alive(pid), true, "the service was not stopped");
      assert.equal(read(r, "data/tinkerglass/run/demo_svc/started").trim().split("\n").length, 1, "and not restarted");
      assert.equal(healthy(r), true, "the session it kept is still the healthy one");
    } finally {
      writeFileSync(index, good);
    }
    assert.equal(tgd(r, "stop").ok, true);
  });

  for (const [what, line, said, verb] of [["reboot", "rebooting the unit", "the unit reboots", "reboots"],
    ["off", "powering the unit off", "the unit switches off", "switches off"]] as const) {
    test(`power ${what} names the unit, not the goggles`, async () => {
      const r = makeRoot();
      assert.equal(tgd(r, "commit", stage(r, { link: FAKE_LINK })).ok, true);
      const no = tgd(r, "power", what);
      assert.equal(no.error, `no session runs: the session ${verb} the unit (init refuses sys.powerctl to this shell), so the mods have to be running`);
      const c = session(r, "start");
      await until(() => healthy(r));
      const yes = tgd(r, "power", what);
      assert.deepEqual([yes.ok, yes.line], [true, said]);
      assert.equal(await exited(c), 0);
      const log = read(r, "data/tinkerglass/log/tinkerglass.log");
      assert.ok(log.includes(line), line);
      assert.doesNotMatch(log, /goggles/);
    });
  }
});
