// Host tests for tgd's tiered boot-attempt ladder (full -> safe mode -> paused).
// Fixtures in tgd.fixture.ts.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRoot, stage, tgd, read, until, session, exited, test, describe, type Root } from "./tgd.fixture.ts";

describe("tgd tiered boot ladder", () => {
  // A supervised service.run mod that marks when it starts.
  const svc = ["#!/bin/sh", 'mkdir -p "$TG_RUN_DIR"', 'touch "$TG_RUN_DIR/started"', "trap 'exit 0' TERM", "while true; do sleep 1; done", ""].join("\n");

  // A headless install with one service.run mod and a tiered ladder: safe mode at 2, pause at 3.
  function armTiered(r: Root) {
    const st = stage(r, { headless: true, bypassKey: 200, services: { demo_svc: svc }, extra: ["boot_attempts 2 3"] });
    assert.equal(tgd(r, "commit", st).ok, true);
    assert.equal(tgd(r, "arm").ok, true);
  }
  const attemptsFile = (r: Root) => join(r.dir, "data/tinkerglass/state/attempts");
  const started = (r: Root) => existsSync(join(r.dir, "data/tinkerglass/run/demo_svc/started"));

  test("below the safe threshold the service.run mod runs", async () => {
    const r = makeRoot();
    armTiered(r);
    writeFileSync(attemptsFile(r), "0\n"); // < safe (2): full session
    const c = session(r, "boot");
    await until(() => started(r));
    tgd(r, "stop");
    await exited(c);
  });

  test("in the safe band the session comes up but the service.run mod stays off", async () => {
    const r = makeRoot();
    armTiered(r);
    writeFileSync(attemptsFile(r), "2\n"); // == safe (2), < max (3): safe mode
    const c = session(r, "boot");
    await until(() => read(r, "data/tinkerglass/log/tinkerglass.log").includes("safe mode"));
    assert.equal(started(r), false, "the service.run mod is skipped in safe mode");
    tgd(r, "stop");
    await exited(c);
  });

  test("at the max threshold boot start pauses", async () => {
    const r = makeRoot();
    armTiered(r);
    writeFileSync(attemptsFile(r), "3\n"); // == max (3): paused
    await exited(session(r, "boot"));
    assert.match(read(r, "data/tinkerglass/state/last_boot"), /paused/);
    assert.equal(started(r), false);
  });

  // An always-on rescue core (rescue:true): supervised in every band, safe mode included.
  const rescueSvc = ["#!/bin/sh", 'mkdir -p "$TG_RUN_DIR"', 'touch "$TG_RUN_DIR/started"', "trap 'exit 0' TERM", "while true; do sleep 1; done", ""].join("\n");
  function armRescue(r: Root) {
    const st = stage(r, {
      headless: true, bypassKey: 200,
      services: { demo_svc: svc }, rescues: { rescue_adb: rescueSvc },
      extra: ["boot_attempts 2 3"],
    });
    assert.equal(tgd(r, "commit", st).ok, true);
    assert.equal(tgd(r, "arm").ok, true);
  }
  const rescueStarted = (r: Root) => existsSync(join(r.dir, "data/tinkerglass/run/rescue_adb/started"));

  test("below the safe threshold both the rescue core and the service.run mod run", async () => {
    const r = makeRoot();
    armRescue(r);
    writeFileSync(attemptsFile(r), "0\n"); // < safe (2): full session
    const c = session(r, "boot");
    await until(() => rescueStarted(r) && started(r));
    // the rescue core is counted among the healthy cores (the health report names it)
    await until(() => /healthy \(headless.*rescue_adb=running/.test(read(r, "data/tinkerglass/log/tinkerglass.log")));
    tgd(r, "stop");
    await exited(c);
  });

  test("in the safe band the rescue core still runs while the service.run mod stays off", async () => {
    const r = makeRoot();
    armRescue(r);
    writeFileSync(attemptsFile(r), "2\n"); // == safe (2), < max (3): safe mode
    const c = session(r, "boot");
    await until(() => read(r, "data/tinkerglass/log/tinkerglass.log").includes("safe mode"));
    await until(() => rescueStarted(r), 8000); // the rescue core comes up in safe mode
    assert.equal(started(r), false, "the plain service.run mod is skipped in safe mode");
    // the rescue core is still counted among the healthy cores in safe mode
    await until(() => /healthy \(headless.*rescue_adb=running/.test(read(r, "data/tinkerglass/log/tinkerglass.log")));
    tgd(r, "stop");
    await exited(c);
  });
});
