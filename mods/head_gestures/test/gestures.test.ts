// Host unit tests for mods/head_gestures (DSP state machine + manifest sync).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const modDir = join(here, "..");
const manifest = JSON.parse(readFileSync(join(modDir, "mod.json"), "utf8"));

test("head_gestures manifest schema, platforms, requires, and config bounds stay valid", () => {
  assert.equal(manifest.schema, 3);
  assert.equal(manifest.id, "head_gestures");
  assert.equal(manifest.maturity, "beta");
  assert.equal(manifest.default, false);
  assert.deepEqual(manifest.platforms, { zv902: "1.0.1600" });
  assert.ok(manifest.requires?.["core.hub"]);
  assert.ok(manifest.requires?.["core.display"]);

  const actions = ["Off", "Telemetry HUD", "Toggle Record", "Quick Mute", "Real View", "Open Console"];
  assert.deepEqual(manifest.config.left_action.options, actions);
  assert.deepEqual(manifest.config.right_action.options, actions);
  assert.deepEqual(manifest.config.nod_action.options, actions);
  assert.deepEqual(manifest.config.trigger_mode.options, ["Double gesture", "Hold (0.6 s)", "Single flick"]);
  assert.equal(manifest.config.angle_deg.min, 20);
  assert.equal(manifest.config.angle_deg.max, 55);
  assert.equal(manifest.config.hud_seconds.min, 2);
  assert.equal(manifest.config.hud_seconds.max, 15);
  assert.deepEqual(manifest.config.hud_position.options, ["Top center", "Bottom center", "Top left", "Top right"]);
});

test("head_gestures C DSP engine compiles cleanly with -Wall -Wextra -Werror and passes all checks", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-hg-test-"));
  try {
    const bin = join(dir, "driver");
    execFileSync("cc", [
      "-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11",
      join(here, "driver.c"),
      "-lm",
      "-o", bin,
    ], { stdio: "pipe" });
    const out = execFileSync(bin, { encoding: "utf8" }).trim();
    assert.equal(out, "head_gestures driver OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
