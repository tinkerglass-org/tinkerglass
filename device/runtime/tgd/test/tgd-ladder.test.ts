// The recovery ladder of the O4 Air Unit (its tgd build: platforms.za530.limits): failed boot
// starts in a row run a full session, then safe mode (no mod services), then pause boot start.
// Run: pnpm test (or tsx --test device/runtime/tgd/test/tgd-ladder.test.ts)
import "./headless-platform.ts";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import device from "../../../../contract/device.json" with { type: "json" };
import firmware from "../../../../contract/firmware.json" with { type: "json" };
import { FAKE_LINK, fakeMem } from "./hostbuild.ts";
import { PLATFORM, makeRoot, plantStanza, stage, tgd, read, until, session, exited, describe, test, type Root } from "./tgd.fixture.ts";

const RESCUE = ["#!/bin/sh", 'echo "start pid=$$" >> "$TG_ROOT/rescue.log"', "trap 'exit 0' TERM", 'while [ -d "$TG_ROOT" ]; do sleep 0.05; done', ""].join("\n");
const SVC = ["#!/bin/sh", 'mkdir -p "$TG_RUN_DIR"', 'touch "$TG_RUN_DIR/started"', "trap 'exit 0' TERM", "while true; do sleep 1; done", ""].join("\n");
const { boot_attempts_safe: SAFE, boot_attempts_max: MAX } = firmware.platforms.za530.limits;

describe("recovery ladder (za530)", () => {
  function armed(r: Root, attempts: number) {
    fakeMem(r.dir, { [Number(firmware.platforms.za530.selinux_state[0])]: 0x01000100 });   // the boot switch flips it
    assert.equal(tgd(r, "commit", stage(r, { link: FAKE_LINK, rescue: RESCUE, services: { demo_svc: SVC } })).ok, true);
    plantStanza(r, firmware.platforms.za530.boot_stanza);
    assert.equal(tgd(r, "arm").ok, true);
    writeFileSync(join(r.dir, "data/tinkerglass/state/attempts"), `${attempts}\n`);
  }
  const started = (r: Root) => existsSync(join(r.dir, "data/tinkerglass/run/demo_svc/started"));
  const healthy = (r: Root) => / ui 0, healthy, /.test(String((tgd(r, "status").session as { text: unknown }).text));
  const lastBoot = (r: Root) => read(r, "data/tinkerglass/state/last_boot");

  test("the thresholds are the O4's own, with a safe band below the pause", () => {
    assert.equal(PLATFORM, "za530");
    assert.ok(SAFE > 0 && SAFE < MAX, `safe ${SAFE} < max ${MAX}`);
    assert.equal(device.limits.boot_attempts_safe, device.limits.boot_attempts_max, "no safe band elsewhere");
    assert.match(String(tgd(makeRoot(), "status").attempts), new RegExp(`^0 of ${MAX}$`));
  });

  test("below the safe threshold the mod services run", async () => {
    const r = makeRoot();
    armed(r, SAFE - 1);
    const c = session(r, "boot");
    await until(() => started(r));
    await until(() => healthy(r));
    assert.doesNotMatch(lastBoot(r), /safe mode/);
    assert.match(read(r, "rescue.log"), /^start pid=\d+/m, "the rescue core runs in a full session too");
    assert.equal(tgd(r, "stop").ok, true);
    await exited(c);
  });

  test("in the safe band the core processes run, the mod services stay off, and a healthy start clears the count", async () => {
    const r = makeRoot();
    armed(r, SAFE);
    const c = session(r, "boot");
    await until(() => /^\S+ ok/.test(lastBoot(r)));
    assert.match(read(r, "data/tinkerglass/log/tinkerglass.log"), /safe mode \(core processes only, mod services off\)/);
    assert.match(read(r, "data/tinkerglass/log/tinkerglass.log"), /safe mode: 1 mod service\(s\) held back/);
    assert.match(read(r, "link.log"), /^start pid=\d+ dir=/m, "the link core runs in safe mode");
    assert.match(read(r, "rescue.log"), /^start pid=\d+/m, "the rescue core runs in safe mode");
    assert.match(read(r, "data/tinkerglass/log/tinkerglass.log"), /healthy \(headless.* rescue=running/, "and counts for health");
    assert.equal(started(r), false, "the mod service is held back");
    assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "0", "the healthy safe-mode start gave the attempt back");
    assert.equal(tgd(r, "stop").ok, true);
    await exited(c);
  });

  test("at the max boot start pauses: no session", async () => {
    const r = makeRoot();
    armed(r, MAX);
    await exited(session(r, "boot"));
    assert.match(lastBoot(r), /paused/);
    assert.equal(started(r), false);
    assert.equal(read(r, "link.log"), "", "nothing ran");
    const log = read(r, "data/tinkerglass/log/tinkerglass.log");
    assert.match(log, new RegExp(`boot: ${MAX} starts without a healthy session, boot start paused`), "no stock UI on a headless unit");
    assert.doesNotMatch(log, /\bUI\b/);
  });

  test("a failed start below the max is retried, not paused (the platform's max, not the default)", async () => {
    const r = makeRoot();
    armed(r, device.limits.boot_attempts_max);
    const c = session(r, "boot");
    await until(() => started(r) || /safe mode/.test(lastBoot(r)));
    assert.doesNotMatch(lastBoot(r), /paused/);
    assert.equal(tgd(r, "stop").ok, true);
    await exited(c);
  });
});
