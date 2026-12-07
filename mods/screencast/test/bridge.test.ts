// The goggles-side bridge's session (bridge/screencast_bridge.c) with fake sources over a socketpair.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../host/testing.ts";

const { after, before, test } = linuxC;

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const TMP = mkdtempSync(join(tmpdir(), "screencast-bridge-"));
const BIN = join(TMP, "bridge");
before(() => {
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-pthread", "-I", resolve(HERE, "../bridge"),
    "-I", join(ROOT, "device/lib/usbvideo"), "-I", join(ROOT, "device/sdk"), "-o", BIN, resolve(HERE, "bridge_test.c")]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

test("a stale HELO, a refused request and a changed request", () => {
  assert.equal(execFileSync(BIN, { timeout: 30000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(), "screencast bridge ok");
});
