// Objective A/B benchmark & regression suite for the merged G3 Fusion Analog Decoder
// (Tinkerglass open-source core + Raven SmartColor/Burst Flywheel, Dual-Stage Hybrid Declicker,
// Auto 0/7.5 IRE NTSC Setup, SNR-Adaptive Gaussian PQ, Field IQM Steady Black, M2M4 mrc4.c).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../host/testing.ts";
import { tmpDir } from "../../../host/leftovers.ts";

const { test } = linuxC;
const DIR = resolve(dirname(fileURLToPath(import.meta.url)));
const BIN = tmpDir("tg-fusion-bench-");

test("merged analog DSP decoder beats baseline across all 6 synthetic RF scenarios", () => {
  const bin = join(BIN, "fusion_bench_test");
  execFileSync("cc", [
    "-O2", "-Wall", "-Wextra", "-std=gnu11",
    "-o", bin,
    join(DIR, "fusion_bench_test.c"),
    join(DIR, "..", "view", "mrc4.c"),
    "-lm",
  ], { stdio: "inherit" });
  const r = spawnSync(bin, [], { encoding: "utf8", timeout: 120000 });
  assert.equal(r.status, 0, `fusion_bench_test failed:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /ALL 6 G3 FUSION BENCHMARK CHECKS PASSED/);
});
