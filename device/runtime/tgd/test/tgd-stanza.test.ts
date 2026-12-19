// Host tests for the vendor-init-stanza boot trigger (the za530 control-flow inversion):
// boot start is a permanent /vendor init stanza, so arm/disarm are flag-only and never plant or
// remove the /cache trigger. A commit records the mechanism as a state marker; boot.c reads it.
// Fixtures in tgd.fixture.ts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { makeRoot, stage, tgd, triggerFiles, triggerPresent, session, until, read, exited, test, describe, type Root } from "./tgd.fixture.ts";

describe("tgd vendor-stanza boot start", () => {
  const markerFile = (r: Root) => join(r.dir, "data/tinkerglass/state/boot_trigger");
  const marker = (r: Root) => read(r, "data/tinkerglass/state/boot_trigger").trim();
  const armedOn = (r: Root) => existsSync(join(r.dir, "data/tinkerglass/state/armed"));

  function armStanza(r: Root) {
    const st = stage(r, { headless: true, extra: ["boot_trigger stanza"] });
    assert.equal(tgd(r, "commit", st).ok, true);
    assert.equal(tgd(r, "arm").ok, true);
  }

  test("commit records the stanza marker and arm plants no /cache trigger", () => {
    const r = makeRoot();
    armStanza(r);
    assert.equal(marker(r), "stanza", "commit records the boot-start mechanism");
    const t = triggerFiles(r);
    assert.equal(t.block, "", "arm plants no /cache block on a stanza platform");
    assert.equal(t.tag, "", "arm plants no /cache tag on a stanza platform");
    assert.equal(triggerPresent(r), true, "status reports the permanent stanza as present");
    assert.equal(armedOn(r), true, "the armed flag is the gate");
  });

  test("disarm is flag-only: the armed flag clears, the stanza stays", () => {
    const r = makeRoot();
    armStanza(r);
    assert.equal(tgd(r, "disarm").ok, true);
    assert.equal(armedOn(r), false, "disarm clears the armed flag");
    assert.equal(marker(r), "stanza", "disarm never removes the stanza marker");
    assert.equal(triggerFiles(r).block, "", "disarm plants nothing in /cache");
  });

  test("a boot comes up off the armed flag, creating no /cache trigger", async () => {
    const r = makeRoot();
    const svc = ["#!/bin/sh", 'mkdir -p "$TG_RUN_DIR"', 'touch "$TG_RUN_DIR/started"', "trap 'exit 0' TERM", "while true; do sleep 1; done", ""].join("\n");
    const st = stage(r, { headless: true, services: { demo_svc: svc }, extra: ["boot_trigger stanza"] });
    assert.equal(tgd(r, "commit", st).ok, true);
    assert.equal(tgd(r, "arm").ok, true);
    const c = session(r, "boot");
    await until(() => existsSync(join(r.dir, "data/tinkerglass/run/demo_svc/started")));
    assert.equal(triggerFiles(r).block, "", "boot creates no /cache trigger on a stanza platform");
    tgd(r, "stop");
    await exited(c);
  });

  test("a later non-stanza install clears a stale stanza marker", () => {
    const r = makeRoot();
    armStanza(r);
    assert.equal(marker(r), "stanza");
    const st = stage(r, { headless: true, version: "0.2.0" });
    assert.equal(tgd(r, "commit", st).ok, true);
    assert.equal(existsSync(markerFile(r)), false, "a version that is not a stanza platform clears the marker");
  });
});
