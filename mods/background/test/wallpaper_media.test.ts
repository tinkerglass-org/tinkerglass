import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../host/testing.ts";
import { tmpDir } from "../../../host/leftovers.ts";

const { after, before, test } = linuxC;
const DIR = resolve(dirname(fileURLToPath(import.meta.url)));
const BIN = tmpDir("tg-background-wallpaper-media-");

before(() => {
  execFileSync("cc", [
    "-O1", "-Wall", "-Wextra", "-std=gnu11",
    "-o", join(BIN, "wallpaper_media_test"), join(DIR, "wallpaper_media_test.c"),
  ], { stdio: "inherit" });
});
after(() => rmSync(BIN, { recursive: true, force: true }));

test("wallpaper.mp4 priority, legacy fallback, dynamic duration and invalid-media fallback", () => {
  const r = spawnSync(join(BIN, "wallpaper_media_test"), { encoding: "utf8" });
  assert.equal(r.status, 0, `wallpaper media selection failed:\n${r.stdout ?? ""}${r.stderr ?? ""}`);
  assert.match(r.stdout ?? "", /6 cases PASS/);
});
