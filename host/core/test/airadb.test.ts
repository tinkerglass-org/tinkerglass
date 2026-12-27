// Unit tests for the air-unit session-ADB unlock (airadb.ts) against a fake DUML pipe that answers
// like the O4's dji_blackbox handler. No hardware; the frame format and rc oracle are exercised
// here, the end-to-end sequence is NOT re-validated on za530 (see docs/safety.md).
// Run: pnpm test (or tsx --test host/core/test/airadb.test.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { airBeacon, airUnlock, beaconDevice, crcFrames, AIR_RC } from "../src/airadb.ts";
import { blackboxConfig, firmwareInfo } from "../src/contract.ts";
import { frame } from "../src/duml.ts";
import { parseDumlFrames, parseDumlFrames as parseFrames, type DumlFrame } from "../src/blackbox.ts";

const CFG = blackboxConfig("za530")!;
const U = firmwareInfo(null, "za530").adbUnlock!;

// A reply frame addressed back to the host with the command's cmd_set/cmd_id and rc as the last byte.
const reply = (rc: number) => frame([CFG.target, CFG.sender, 0, 0, CFG.cmd_type | 0x80, CFG.cmd_set, CFG.cmd_id, 0x02, rc]);
// The 1 Hz identity beacon.
const beacon = (id = "ZA530-0001") => {
  const b = new TextEncoder().encode(id);
  return frame([U.beacon.sender, CFG.sender, 0, 0, 0x40, U.beacon.cmd_set, U.beacon.cmd_id, ...b, 0]);
};

/** A fake pipe: each injected command is answered by rcFor(command); the beacon is fed on demand.
 *  After `dropAfter` injections every transfer throws (the gadget dropped), unless `silentRun`. */
function fakePipe(opts: {
  rcFor: (cmd: string) => number | null;
  withBeacon?: boolean;
  dropAfterRun?: boolean;
}) {
  const inbox: Uint8Array[] = [];
  let dropped = false;
  const sent: string[] = [];
  if (opts.withBeacon !== false) inbox.push(beacon());
  const decodeCmd = (f: DumlFrame): string => {
    // payload: prefix(3) len "foo;<cmd>" 00
    const len = f.payload[CFG.payload_prefix.length];
    const s = f.payload.subarray(CFG.payload_prefix.length + 1, CFG.payload_prefix.length + 1 + len);
    return new TextDecoder().decode(s).replace(/^foo;/, "");
  };
  return {
    sent,
    async transferOut(_ep: number, data: Uint8Array) {
      if (dropped) throw new Error("device gone");
      const f = parseFrames(data)[0];
      if (!f) return;
      const cmd = decodeCmd(f);
      sent.push(cmd);
      const rc = opts.rcFor(cmd);
      if (rc !== null) inbox.push(reply(rc));
      if (opts.dropAfterRun && cmd.startsWith("sh ")) dropped = true;   // the run step re-composes USB
    },
    async transferIn(_ep: number, _len: number) {
      if (dropped) throw new Error("device gone");
      const next = inbox.shift();
      if (!next) { await new Promise((r) => setTimeout(r, 5)); return { data: null }; }
      return { data: { buffer: next.buffer, byteOffset: next.byteOffset, byteLength: next.byteLength } };
    },
  };
}

const okUnlessProbeFails = (fail?: string) => (cmd: string): number =>
  cmd === fail ? AIR_RC.NO_HANDLER : AIR_RC.OK;

describe("airadb: frame helpers", () => {
  test("crcFrames keeps a torn tail and rejects a corrupt frame", () => {
    const good = reply(AIR_RC.OK);
    const bad = Uint8Array.from(good); bad[bad.length - 1] ^= 0xff;   // break the crc16
    const whole = crcFrames(new Uint8Array([...good, ...bad]));
    assert.equal(whole.frames.length, 1, "the good frame is parsed, the corrupt one dropped");
    const torn = crcFrames(good.subarray(0, good.length - 2));
    assert.equal(torn.frames.length, 0);
    assert.equal(torn.tail.length, good.length - 2, "the incomplete frame is kept for the next read");
  });

  test("crcFrames skips a stray header whose length field would hold back the frames behind it", () => {
    const good = reply(AIR_RC.OK);
    const r = crcFrames(new Uint8Array([0x55, 0xff, 0x03, 0x00, ...good]));
    assert.equal(r.frames.length, 1, "the valid frame after the stray 0x55 is parsed at once");
    assert.equal(r.tail.length, 0);
  });

  test("airBeacon finds the air unit's beacon in a handshake reply, and nothing in other bytes", () => {
    assert.deepEqual(airBeacon(new Uint8Array([0x00, 0x55, ...beacon("ZA530-9"), ...reply(AIR_RC.OK)])), { platform: "za530", device: "ZA530-9" });
    assert.equal(airBeacon(new TextEncoder().encode("<dji><device>wm170</device></dji>")), null);
  });

  test("beaconDevice matches only the configured identity frame", () => {
    assert.equal(beaconDevice(parseDumlFrames(beacon("ZA530-42"))[0], U.beacon), "ZA530-42");
    assert.equal(beaconDevice(parseDumlFrames(reply(AIR_RC.OK))[0], U.beacon), null);
  });
});

describe("airadb: unlock sequence", () => {
  test("a clean run stages, verifies and runs the script, then returns the device", async () => {
    const p = fakePipe({ rcFor: okUnlessProbeFails(), dropAfterRun: true });
    const res = await airUnlock(p, 4, 5, CFG, U, () => {});
    assert.deepEqual(res, { device: "ZA530-0001" });
    assert.ok(p.sent.some((c) => c.startsWith("mkdir -p") && c.includes(U.script)), "the script was written");
    assert.ok(p.sent.includes(`test -f ${U.script_path}`), "and verified");
    assert.ok(p.sent.at(-1)!.startsWith(`sh ${U.script_path}`), "and run last");
  });

  test("a failed required probe aborts before anything is written", async () => {
    const p = fakePipe({ rcFor: okUnlessProbeFails("test -x /system/bin/adbd") });
    await assert.rejects(airUnlock(p, 4, 5, CFG, U, () => {}), /recon probe "adbd present" failed/);
    assert.ok(!p.sent.some((c) => c.startsWith("mkdir -p")), "no write was attempted");
  });

  // The guard command injected before the write (airadb.ts): OK when the path is absent or already
  // holds our own script, non-OK/null otherwise. These fakes answer only that command specially.
  const isGuard = (cmd: string) => cmd.startsWith(`test ! -e ${U.script_path}`);

  test("no file at the path: the guard passes and the script is staged", async () => {
    // `test ! -e … || grep …` returns OK (0) when the file is absent; everything else is OK too.
    const p = fakePipe({ rcFor: () => AIR_RC.OK, dropAfterRun: true });
    const res = await airUnlock(p, 4, 5, CFG, U, () => {});
    assert.deepEqual(res, { device: "ZA530-0001" });
    assert.ok(p.sent.some(isGuard), "the guard ran");
    assert.ok(p.sent.some((c) => c.startsWith("mkdir -p")), "and the script was staged");
  });

  test("our own identical script already present: the guard passes and the write proceeds", async () => {
    // grep -qxF matches, so the guard returns OK just as the absent case does.
    const p = fakePipe({ rcFor: () => AIR_RC.OK, dropAfterRun: true });
    const res = await airUnlock(p, 4, 5, CFG, U, () => {});
    assert.deepEqual(res, { device: "ZA530-0001" });
    assert.ok(p.sent.some((c) => c.startsWith("mkdir -p")), "the write proceeded");
  });

  test("a foreign script at the path: the guard refuses before any write", async () => {
    // grep -qxF finds no matching line, so system() rc != 0 → SHELL_RAN.
    const p = fakePipe({ rcFor: (cmd) => (isGuard(cmd) ? AIR_RC.SHELL_RAN : AIR_RC.OK) });
    await assert.rejects(airUnlock(p, 4, 5, CFG, U, () => {}), /already holds another tool's script/);
    assert.ok(!p.sent.some((c) => c.startsWith("mkdir -p")), "no write was attempted");
  });

  test("a guard the handler rejects is reported as such, not as a foreign script", async () => {
    const p = fakePipe({ rcFor: (cmd) => (isGuard(cmd) ? AIR_RC.FILTERED : AIR_RC.OK) });
    await assert.rejects(airUnlock(p, 4, 5, CFG, U, () => {}), /could not check .*; nothing was written/);
    assert.ok(!p.sent.some((c) => c.startsWith("mkdir -p")), "no write was attempted");
  });

  test("the guard timing out (no reply) also refuses before any write", async () => {
    const p = fakePipe({ rcFor: (cmd) => (isGuard(cmd) ? null : AIR_RC.OK) });
    await assert.rejects(airUnlock(p, 4, 5, CFG, { ...U, reply_ms: 80, busy_ms: 80 }, () => {}),
      /could not check \/data\/dji\/boot-adb\.sh \(no reply\); nothing was written/);
    assert.ok(!p.sent.some((c) => c.startsWith("mkdir -p")), "no write was attempted");
  });

  test("no beacon on this pipe returns null (another interface or a stock unit)", async () => {
    const p = fakePipe({ rcFor: okUnlessProbeFails(), withBeacon: false });
    const res = await airUnlock(p, 4, 5, CFG, { ...U, beacon: { ...U.beacon, wait_ms: 120 } }, () => {});
    assert.equal(res, null);
  });

  test("a clean rc from the run step while the pipe is still alive is an error (the switch did not happen)", async () => {
    const p = fakePipe({ rcFor: okUnlessProbeFails(), dropAfterRun: false });
    await assert.rejects(airUnlock(p, 4, 5, CFG, U, () => {}), /unexpected rc .* from the run step/);
  });
});
