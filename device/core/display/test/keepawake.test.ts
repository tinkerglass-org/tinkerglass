// core.display's idle keep-awake (keepawake.h): while an app holds the display lease, enter
// IdleManager's busy state without a reason; leave only its own reason-less busy on release.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { hostC } from "../../../../host/testing.ts";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../../../../host/leftovers.ts";

const { after, before, test } = hostC;

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = tmpDir("keepawake-");
const BIN = join(TMP, "keepawake");
before(() => {
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-o", BIN, resolve(HERE, "keepawake_driver.c")]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

const run = (lines: string[]) =>
  execFileSync(BIN, { input: lines.join("\n") + "\n" }).toString().trim().split("\n");

test("a lease enters busy from active or screensaver, once, and release leaves own busy", () => {
  assert.deepEqual(run(["tick 1", "show", "tick 1", "show", "tick 0", "show"]), [
    "state=3 held=1 become=1 leave=0 auto=1",
    "state=3 held=1 become=1 leave=0 auto=2",
    "state=0 held=0 become=1 leave=1 auto=3",
  ]);
  assert.deepEqual(run(["state 1", "tick 1", "show"]), ["state=3 held=1 become=1 leave=0 auto=1"]);
  assert.deepEqual(run(["state 4", "tick 1", "show"]), ["state=3 held=1 become=1 leave=0 auto=1"]);
});

test("a DJI busy reason is left alone, and no lease means no IdleManager access", () => {
  assert.deepEqual(run(["state 3", "reason 5", "tick 0", "show"]), ["state=3 held=0 become=0 leave=0 auto=0"]);
  assert.deepEqual(run(["tick 1", "reason 5", "tick 0", "show"]), ["state=3 held=0 become=1 leave=0 auto=2"]);
});

test("releasing while another state needs no call", () => {
  assert.deepEqual(run(["tick 1", "state 0", "tick 0", "show"]), ["state=0 held=0 become=1 leave=0 auto=2"]);
});

test("deeper idle states are left to DJI's own timers, as on Goggles 3 and N3", () => {
  for (const state of [2, 5, 6, 7]) {
    assert.deepEqual(run([`state ${state}`, "tick 1", "show"]), [`state=${state} held=1 become=0 leave=0 auto=1`]);
    assert.deepEqual(run([`state ${state}`, "tick 0", "show"]), [`state=${state} held=0 become=0 leave=0 auto=0`]);
  }
});

test("a display lease never releases a busy state it found already active", () => {
  assert.deepEqual(run(["state 3", "tick 1", "tick 0", "show"]), ["state=3 held=0 become=0 leave=0 auto=2"]);
  assert.deepEqual(run(["tick 1", "state 5", "tick 1", "state 3", "tick 0", "show"]),
    ["state=3 held=0 become=1 leave=0 auto=3"]);
});
