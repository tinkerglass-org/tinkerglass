// Continuous fractional media0_pll panel clock trimming.
// Run: pnpm test (or tsx --test mods/analog/test/pll_trim.test.ts)
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../host/testing.ts";

const { after, before, test } = linuxC;

const DIR = resolve(dirname(fileURLToPath(import.meta.url)));
const BIN = mkdtempSync(join(tmpdir(), "tg-pll-trim-"));

before(() => {
  execFileSync("cc", ["-O2", "-Wall", "-Wextra", "-std=gnu11",
    "-o", join(BIN, "pll_trim_test"), join(DIR, "pll_trim_test.c"), "-lm"], { stdio: "inherit" });
});
after(() => rmSync(BIN, { recursive: true, force: true }));

test("pll_trim: fraction math, slew limit, and zero-blink tracking across +/-35 ppm drift", () => {
  const r = spawnSync(join(BIN, "pll_trim_test"), { encoding: "utf8" });
  assert.equal(r.status, 0, `pll_trim_test failed:\n${r.stdout ?? ""}${r.stderr ?? ""}`);
});
