// core.display tells the UI that the OTG setting is available (otgset.h).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { hostC } from "../../../../host/testing.ts";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../../../../host/leftovers.ts";

const { after, before, test } = hostC;

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = tmpDir("otgset-");
const BIN = join(TMP, "otgset");
before(() => {
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-o", BIN, resolve(HERE, "otgset_driver.c")]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

test("retries until the UI takes the status, once, and gives up without the symbols", () => {
  assert.equal(execFileSync(BIN).toString().trim(), "OK");
});
