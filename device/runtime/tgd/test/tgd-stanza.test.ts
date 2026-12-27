// Boot start through a permanent /vendor init stanza (the O4 Air Unit's tgd build:
// platforms.za530.boot_trigger): arm and disarm only set the armed flag, never a /cache trigger,
// and the stanza's `tgd boot` does nothing unless armed. Arming needs the stanza in its file
// (platforms.za530.boot_stanza, a stock file openO4 appends to): a line that is not a comment with
// boot_stanza_marker, read in the session domain.
// Run: pnpm test (or tsx --test device/runtime/tgd/test/tgd-stanza.test.ts)
import "./headless-platform.ts";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import firmware from "../../../../contract/firmware.json" with { type: "json" };
import { FAKE_LINK, fakeMem } from "./hostbuild.ts";
import { PLATFORM, CACHE, makeRoot, plantStanza, stage, tgd, read, until, session, exited, triggerPresent, describe, test, type Root } from "./tgd.fixture.ts";

describe("vendor init stanza boot start (za530)", () => {
  const armedFlag = (r: Root) => existsSync(join(r.dir, "data/tinkerglass/state/armed"));
  const noCache = (r: Root) => !existsSync(join(r.dir, CACHE, "UP_INFO_BLK_UP_TEST_SAVED_CMD")) && !existsSync(join(r.dir, CACHE, "upgrade_info"));
  const STANZA = firmware.platforms.za530.boot_stanza;
  function installed(r: Root, stanza = true) {
    fakeMem(r.dir, { [Number(firmware.platforms.za530.selinux_state[0])]: 0x01000100 });
    const c = tgd(r, "commit", stage(r, { link: FAKE_LINK }));
    assert.equal(c.ok, true);
    if (stanza) plantStanza(r, STANZA);
    return c;
  }

  test("the build is the O4's, with the stanza trigger", () => {
    assert.equal(PLATFORM, "za530");
    assert.equal(firmware.platforms.za530.boot_trigger, "vendor_init_stanza");
  });

  test("arm and disarm set only the armed flag; the trigger reads as present", () => {
    const r = makeRoot();
    installed(r);
    assert.equal(tgd(r, "arm").ok, true);
    assert.equal(armedFlag(r), true);
    assert.equal(noCache(r), true, "arm plants nothing in /cache");
    assert.equal(triggerPresent(r), true, "the stanza's file counts as the trigger");
    assert.equal(tgd(r, "disarm").ok, true);
    assert.equal(armedFlag(r), false);
    assert.equal(noCache(r), true);
  });

  test("arming refuses while the stanza is missing; disarm and the kill switch need none", () => {
    const r = makeRoot();
    installed(r, false);
    assert.equal(triggerPresent(r), false, "status reports the missing stanza");
    const a = tgd(r, "arm");
    assert.equal(a.ok, false);
    assert.match(String(a.error), new RegExp(`${STANZA.replace(/[.]/g, "\\.")}.*openO4`));
    assert.equal(armedFlag(r), false);
    assert.equal(tgd(r, "disarm").ok, true);
    assert.equal(tgd(r, "safe", "on").ok, true);
    assert.equal(tgd(r, "safe", "off").ok, true);
    plantStanza(r, STANZA);
    assert.equal(tgd(r, "arm").ok, true, "arms once the stanza is there");
  });

  test("a stock file without the stanza is no trigger: arming refuses and names the marker", () => {
    const r = makeRoot();
    installed(r, false);
    const MARKER = firmware.platforms.za530.boot_stanza_marker;
    for (const body of [
      "",                                                  // the stock file as DJI ships it
      `# service tinkerglass_boot ${MARKER}\n`,             // commented out
      `service tinkerglass_boot ${MARKER}x\n`,              // another program
      "service tinkerglass_boot /data/tinkerglass/current/bin/tgd boot\n",
    ]) {
      plantStanza(r, STANZA, body);
      assert.equal(triggerPresent(r), false, JSON.stringify(body));
      assert.equal(tgd(r, "status").boot_trigger, false, "status: no trigger, not 'not readable'");
      const a = tgd(r, "arm");
      assert.equal(a.ok, false);
      assert.match(String(a.error), /has no stanza that runs \/vendor\/tinkerglass\/current\/bin\/tgd boot.*openO4/);
      assert.equal(armedFlag(r), false);
    }
    assert.match(String(tgd(r, "log").log), /boot stanza absent: .*has no stanza/);
    plantStanza(r, STANZA, `service tinkerglass_boot ${MARKER}\r\n    disabled\r\n`);
    assert.equal(tgd(r, "arm").ok, true, "a CRLF file with the stanza arms");
  });

  test("an unreadable stanza file is told apart from a missing stanza", () => {
    const r = makeRoot();
    installed(r, false);
    mkdirSync(join(r.dir, STANZA), { recursive: true });   // open succeeds, read fails (EISDIR)
    const st = tgd(r, "status");
    assert.equal(st.boot_trigger, "not readable");
    const a = tgd(r, "arm");
    assert.equal(a.ok, false);
    assert.match(String(a.error), /cannot read .*init\.e3t\.usb\.rc \(.+\), so its boot stanza cannot be checked/);
    assert.match(String(tgd(r, "log").log), /boot stanza unreadable in \S+: cannot read/);
    assert.equal(armedFlag(r), false);
    assert.equal(tgd(r, "disarm").ok, true, "disarm never needs it");
  });

  test("a stanza file this user may not read reports EACCES", { skip: process.getuid?.() === 0 && "root reads any file" }, () => {
    const r = makeRoot();
    installed(r);
    chmodSync(join(r.dir, STANZA), 0o000);
    try {
      assert.equal(tgd(r, "status").boot_trigger, "not readable");
      assert.match(String(tgd(r, "arm").error), /\(Permission denied\)/);
    } finally { chmodSync(join(r.dir, STANZA), 0o644); }
  });

  test("an armed unit whose stanza went missing still disarms and switches the kill switch", () => {
    const r = makeRoot();
    installed(r);
    assert.equal(tgd(r, "arm").ok, true);
    rmSync(join(r.dir, STANZA));
    assert.equal(triggerPresent(r), false);
    assert.equal(tgd(r, "safe", "on").ok, true);
    assert.equal(tgd(r, "safe", "off").ok, true, "safe off while armed plants nothing here");
    assert.equal(tgd(r, "disarm").ok, true);
    assert.equal(armedFlag(r), false);
  });

  test("an install's settle does not arm without the stanza", async () => {
    const r = makeRoot();
    const c = installed(r, false);
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => / ui 0, healthy, /.test(String((tgd(r, "status").session as { text: unknown }).text)));
    const s = tgd(r, "settle", String(c.dir), String(c.install_id), "arm");
    assert.equal(s.ok, false);
    assert.match(String(s.error), /openO4/);
    assert.equal(armedFlag(r), false);
    assert.equal(tgd(r, "stop").ok, true);
  });

  test("an armed boot runs the session and plants nothing", async () => {
    const r = makeRoot();
    installed(r);
    assert.equal(tgd(r, "arm").ok, true);
    const c = session(r, "boot");
    await until(() => /^\S+ ok/.test(read(r, "data/tinkerglass/state/last_boot")));
    assert.match(read(r, "link.log"), /^start pid=\d+/m);
    assert.equal(noCache(r), true, "a boot plants no /cache trigger");
    assert.equal(tgd(r, "stop").ok, true);
    await exited(c);
  });

  test("a persistent commit does not inherit an armed flag; only the install's own settle arms", async () => {
    const r = makeRoot();
    installed(r);
    assert.equal(tgd(r, "arm").ok, true);
    const c = tgd(r, "commit", stage(r, { version: "0.2.0", link: FAKE_LINK }));
    assert.equal(c.ok, true, c.error);
    assert.equal(armedFlag(r), false, "the commit disarmed");
    await exited(session(r, "boot"));
    assert.equal(read(r, "link.log"), "", "the next boot runs nothing");
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => / ui 0, healthy, /.test(String((tgd(r, "status").session as { text: unknown }).text)));
    assert.equal(tgd(r, "settle", String(c.dir), String(c.install_id), "disarm").ok, true);
    assert.equal(armedFlag(r), false, "settled without boot start: still off");
    assert.equal(tgd(r, "stop").ok, true);
    const d = tgd(r, "commit", stage(r, { version: "0.3.0", link: FAKE_LINK }));
    assert.equal(d.ok, true, d.error);
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => / ui 0, healthy, /.test(String((tgd(r, "status").session as { text: unknown }).text)));
    assert.equal(tgd(r, "settle", String(d.dir), String(d.install_id), "arm").ok, true);
    assert.equal(armedFlag(r), true, "an install that asks for boot start arms");
    assert.equal(tgd(r, "stop").ok, true);
  });

  test("a RAM commit keeps the armed flag of the install under it", () => {
    const r = makeRoot();
    installed(r);
    assert.equal(tgd(r, "arm").ok, true);
    assert.equal(tgd(r, "commit", stage(r, { version: "0.2.0", link: FAKE_LINK }), "--ram").ok, true);
    assert.equal(armedFlag(r), true, "a reboot ends the RAM try and boots the armed install");
  });

  test("a disarmed boot and a kill-switch boot leave the unit stock", async () => {
    const r = makeRoot();
    installed(r);
    await exited(session(r, "boot"));
    assert.equal(read(r, "link.log"), "", "not armed: nothing runs");
    assert.equal(tgd(r, "arm").ok, true);
    assert.equal(tgd(r, "safe", "on").ok, true);
    await exited(session(r, "boot"));
    assert.equal(read(r, "link.log"), "", "kill switch: nothing runs");
    assert.equal(noCache(r), true);
  });
});
