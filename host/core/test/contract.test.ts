import assert from "node:assert/strict";
import { test } from "node:test";
import { platformInfo } from "../src/contract.ts";

test("za530 surfaces the vendor-init-stanza boot trigger and tiered thresholds", () => {
  const p = platformInfo("za530");
  assert.equal(p.bootTrigger, "vendor_init_stanza");
  assert.equal(p.bootAttemptsSafe, 3); // N: safe-mode band
  assert.equal(p.bootAttemptsMax, 5); // M: DUML-only band
});

test("zv902 keeps the default cache trigger and binary attempts (no per-platform override)", () => {
  const p = platformInfo("zv902");
  assert.equal(p.bootTrigger, "cache_upgrade_test");
  assert.equal(p.bootAttemptsSafe, undefined);
  assert.equal(p.bootAttemptsMax, undefined);
});
