// Host unit tests for core.modem's pure-C IM*H v2 door builder, cp.img CTR-bitflip patcher and JSON rewriter.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ccSanitized, hostC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";

const { after, before, test } = hostC;
const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = tmpDir("core-modem-");
const BIN = join(TMP, "driver");

before(() => ccSanitized(BIN, resolve(HERE, "driver.c"), ["-O1", "-g", "-Wall", "-Wextra", "-Werror", "-std=gnu11"]));
after(() => rmSync(TMP, { recursive: true, force: true }));

test("IM*H door builder, cp.img CTR-bitflip patcher, profile mapping and dji.json rewriter", () => {
  const out = execFileSync(BIN).toString().trim();
  assert.equal(out, "ok");
});
