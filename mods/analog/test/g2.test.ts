// Standalone mock HAL and staging checks. No connected hardware or receiver images needed.
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpDir } from "../../../host/leftovers.ts";
import assert from "node:assert/strict";
import { validateManifest } from "../../../host/core/src/mod/manifest.ts";

test("G2 analog offers manual search and leaves Sparrow controls on Goggles 3", () => {
  const source = JSON.parse(readFileSync("mods/analog/mod.json", "utf8"));
  const config = (platform: string) => validateManifest(validateManifest(source, "mod.json", platform)).config!;
  const g2 = config("zv900"), g3 = config("zv902");
  for (const key of ["bandwidth", "antennas", "channel_filter", "cp_offload", "search_on_open"]) {
    assert.ok(!(key in g2) && key in g3, key);
  }
  for (const key of ["picture_shape", "hud_side", "hud_size", "hud_vpos", "temporal_filter"]) {
    assert.ok(key in g2 && key in g3, key);
  }
});

test("G2 queue, display pattern, acquisition and phase conversion", { skip: process.arch !== "arm64" || process.platform === "win32" }, () => {
  const dir = tmpDir("tg-g2-frame-");
  try {
    const bin = join(dir, "g2_display_test");
    execFileSync("cc", ["-std=gnu11", "-O2", "-Idevice/sdk", "mods/analog/test/g2_display_test.c", "-o", bin, "-lm", "-lpthread", "-ldl"]);
    execFileSync(bin);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G2 rejects wrong receiver images, processes and stage receipts", { skip: process.platform === "win32" }, () => {
  execFileSync("python3", ["-I", "mods/analog/test/g2_receiver_test.py"]);
});

test("G2 aligns rotating FM windows with their snapshots and manual timing", { skip: process.platform === "win32" }, () => {
  execFileSync("python3", ["-I", "mods/analog/test/g2_fm_verify_test.py"]);
});

test("G2 scan finds clean and clipped R1 video without a power estimate", { skip: process.platform === "win32" }, () => {
  const dir = tmpDir("tg-g2-scan-");
  try {
    const bin = join(dir, "scan");
    execFileSync("cc", ["-std=gnu11", "-O2", "-ffp-contract=off", "mods/analog/test/g2_scan_test.c", "-o", bin, "-lm"]);
    execFileSync(bin, [join(dir, "scan.txt")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G2 refuses unfinished staging before claiming the stock radio", { skip: process.platform === "win32" }, () => {
  const dir = tmpDir("tg-g2-stage-");
  try {
    const bin = join(dir, "g2_stage_test");
    // No test reaches the child-launch path. Mac hosts lack this Linux header.
    if (process.platform === "darwin") {
      mkdirSync(join(dir, "sys"));
      writeFileSync(join(dir, "sys/prctl.h"), "#define prctl(...) ((void)0)\n");
    }
    execFileSync("cc", ["-std=gnu11", "-O1", "-Idevice/sdk", "-I" + dir,
      "mods/analog/test/g2_stage_test.c", "-o", bin]);
    execFileSync(bin, { cwd: dir, stdio: "pipe", timeout: 5000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G2 manual channel entry, sync, armed refusal and scan cancellation", { skip: process.platform === "win32" }, () => {
  const dir = tmpDir("tg-g2-channel-");
  try {
    const cc = ["-std=gnu11", "-DTG_HOST", "-O2", "-ffunction-sections", "-fdata-sections",
      process.platform === "darwin" ? "-Wl,-dead_strip" : "-Wl,--gc-sections",
      "-Idevice/sdk", "-Idevice/runtime/common", "-Idevice/lib/ui"];
    const entry = join(dir, "entry"), channels = join(dir, "channels");
    execFileSync("cc", [...cc, "mods/analog/test/g2_entry_test.c", "-o", entry]);
    execFileSync("cc", [...cc, "mods/analog/test/g2_channels_test.c", "device/runtime/common/tgc.c", "-o", channels]);
    execFileSync(entry, { cwd: dir, timeout: 5000 });
    for (const mode of ["direct", "armed", "cancel"])
      execFileSync(channels, [mode], { cwd: dir, timeout: 5000, env: { ...process.env, TG_ROOT: join(dir, mode) } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
