import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../host/testing.ts";
import { tmpDir } from "../../../host/leftovers.ts";

const { after, before, test } = linuxC;
const DIR = resolve(dirname(fileURLToPath(import.meta.url)));
const BIN = tmpDir("tg-background-mp4-");

before(() => {
  execFileSync("cc", [
    "-O1", "-Wall", "-Wextra", "-std=gnu11",
    "-o", join(BIN, "mp4_test"), join(DIR, "mp4_test.c"),
  ], { stdio: "inherit" });
});
after(() => rmSync(BIN, { recursive: true, force: true }));

test("MP4 duration parser validates normal and malformed ISO-BMFF metadata", () => {
  const r = spawnSync(join(BIN, "mp4_test"), { encoding: "utf8" });
  assert.equal(r.status, 0, `the MP4 parser test failed:\n${r.stdout ?? ""}${r.stderr ?? ""}`);
  assert.match(r.stdout ?? "", /6 cases PASS/);
});
