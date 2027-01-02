// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { genHeader } from "../../../../host/cli/src/gen.ts";
import { device } from "../../../../host/core/src/contract.ts";
import { hostC, linuxC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";

const { test, after } = process.platform === "darwin" ? hostC : linuxC;
const cwd = tmpDir("g2-launch-");
after(() => rmSync(cwd, { recursive: true, force: true }));

function build(platform: string) {
  const header = join(cwd, platform + ".h");
  writeFileSync(header, genHeader(platform));
  const out = join(cwd, platform);
  execFileSync("cc", ["-std=gnu11", "-Wall", "-Werror", "-include", header, "-I", join(import.meta.dirname, "../../../sdk"), "-o", out,
    join(import.meta.dirname, "g2_ui_test.c")]);
  return (mode: string) => spawnSync(out, [mode], { cwd, timeout: 4000 }).status;
}

test("G2 checks the DJI context before launch and keeps LD_PRELOAD out of runcon", () => {
  const launch = build("zv900");
  assert.equal(launch("service"), 0);
  assert.equal(launch("health"), 0);
  const runcon = join(cwd, "runcon");
  const log = join(cwd, "launch");
  const script = (body: string) => writeFileSync(runcon, "#!/bin/sh\n" + body, { mode: 0o755 });
  assert.equal(launch("missing"), 10);
  script("exit 1\n");
  assert.equal(launch("denied"), 10);
  assert.equal(existsSync(log), false);
  script(`[ -z "$LD_PRELOAD" ] && [ "$1" = "u:r:dji_glasses:s0" ] && [ "$2" = "./env" ] || exit 2
[ "$3" = "./true" ] && exit 0
echo "$TG_CURRENT_DIR $*" >>launch
`);
  assert.equal(launch("start"), 0);
  assert.equal(launch("respawn"), 0);
  assert.equal(launch("vanish"), 127);
  assert.equal(readFileSync(log, "utf8"),
    "/ram/version-under-test u:r:dji_glasses:s0 ./env LD_PRELOAD=loader.so:display.so /system/bin/dji_glasses -g -f\n".repeat(2));
});

test("G3 startup does not require the G2 domain check", () => {
  assert.equal(build("zv902")("normal"), 0);
});

test("production G2 session keeps Home on denial and requires a drawing UI", () => {
  const root = join(cwd, "session"), bin = join(root, "session-test"), header = join(root, "contract.h");
  const runcon = join(root, "system/bin/runcon");
  mkdirSync(join(root, "system/bin"), { recursive: true });
  mkdirSync(join(root, device.paths.run), { recursive: true });
  writeFileSync(header, genHeader("zv900"));
  execFileSync("cc", ["-std=gnu11", "-DTG_HOST", "-include", header, "-ffunction-sections", "-fdata-sections",
    "-Idevice/sdk", "-Idevice/runtime/common", "-Idevice/runtime/tgd", "-Idevice/core/link/gen", "-Idevice/lib/nanopb",
    "device/runtime/tgd/test/g2_session_test.c", "device/runtime/common/tgc.c", "-o", bin,
    process.platform === "darwin" ? "-Wl,-dead_strip" : "-Wl,--gc-sections"],
    { cwd: join(import.meta.dirname, "../../../..") });
  const check = (name: string, age = "60000") =>
    execFileSync(bin, [name], { cwd: root, env: { TG_ROOT: root, TG_TEST_STOCK_AGE_MS: age }, timeout: 5000 });
  check("timing");
  check("denied");
  writeFileSync(runcon, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  check("denied");
  writeFileSync(runcon, `#!/bin/sh
[ -z "$LD_PRELOAD" ] && [ "$2" = "$TG_ROOT/system/bin/env" ] || exit 1
[ "$3" = "$TG_ROOT/system/bin/true" ] && exit 0
[ "$TG_CURRENT_DIR" = /fixture/version ] && [ "$TG_EXPECT" = 1 ] &&
[ "$3" = "LD_PRELOAD=loader.so:display.so" ] && [ "$4" = "$TG_ROOT/system/bin/dji_glasses" ]
`);
  check("age", "-1");
  check("service");
  check("spawn");
  check("health");
});
