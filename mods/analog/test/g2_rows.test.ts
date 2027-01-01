// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../../../host/leftovers.ts";
import { hostC, linuxC } from "../../../host/testing.ts";

const { test, after, before } = process.platform === "darwin" ? hostC : linuxC;
const dir = tmpDir("g2-rows-");
const signal = join(dir, "signal"), decode = join(dir, "decode");
const root = join(import.meta.dirname, "..");
const limit = 5000000;
before(() => {
  execFileSync("cc", ["-std=gnu11", "-O2", "test/g2_rows_signal.c", "-lm", "-o", signal], { cwd: root });
  execFileSync("cc", ["-std=gnu11", "-O3", "-ffp-contract=off", "-DCVBS_OUT_YUV", "-DCVBS_ROW_SINK", "-DTG_RECEIVER_LAYOUT=2",
    "test/g2_rows_test.c", "pigeon/encoder.c", "pigeon/receiver.c", "view/fm_cvbs_demod.c", "-lm", "-o", decode], { cwd: root });
});
after(() => rmSync(dir, { recursive: true, force: true }));
for (const [standard, height] of [["ntsc", "240"], ["pal", "288"]] as const) {
  test("Pigeon radio-side " + standard + " colour, split rows, drops, corruption and short writes", () => {
    const input = execFileSync(signal, [standard], { maxBuffer: limit });
    const run = (mode: string, invert = "0") =>
      execFileSync(decode, [height, mode, invert], { input, encoding: "utf8", timeout: 10000 });
    const result = run("0");
    assert.match(result, /discarded=0/);
    for (const mode of ["1", "2", "3", "4", "5", "6", "7"]) run(mode);
    for (let i = 0; i < input.length; ++i) input[i] = -input[i];
    assert.equal(run("0", "1"), result);
  });
}
test("No fields on a constant input or a repeated noisy pair", () => {
  const input = Buffer.alloc(23040 * 40);
  const run = () => execFileSync(decode, ["0", "0", "0"], { input, encoding: "utf8" });
  assert.match(run(), /pairs=0 fields=0/);
  let seed = 217;
  for (let i = 0; i < 46080; ++i) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    input[i] = seed >>> 24;
  }
  for (let i = 46080; i < input.length; ++i) input[i] = input[i-46080];
  assert.match(run(), /pairs=0 fields=0 .*stale=875520/);
});

test("Pigeon batch writer, fragmented PRW1, idle, stale picture and G2 scaler input", () => {
  const exe = join(dir, "transport");
  execFileSync("cc", ["-O3", "-ffp-contract=off", "-DCVBS_OUT_YUV", "-DCVBS_ROW_SINK", "-DHOST_TEST", "-DTG_RECEIVER_LAYOUT=2",
    "test/g2_rows_arm.c", "pigeon/encoder.c", "pigeon/sender.c", "pigeon/receiver.c",
    "pigeon/transport.c", "view/fm_cvbs_demod.c", "-lm", "-o", exe], { cwd: root });
  const input = Buffer.concat(["ntsc", "pal"].map(kind => execFileSync(signal, [kind], { maxBuffer: limit })));
  execFileSync(exe, { input, timeout: 10000 });
});

test("PRW1 scan, queue, paced PAL/NTSC scaling, expiry, recovery and silence", () => {
  const exe = join(dir, "player");
  execFileSync("cc", ["-std=gnu11", "-O2", "-ffp-contract=off", "-DCVBS_OUT_YUV", "-DCVBS_ROW_SINK", "-DTG_RECEIVER_LAYOUT=2",
    "test/g2_player_test.c", "pigeon/encoder.c", "pigeon/sender.c", "pigeon/receiver.c",
    "pigeon/transport.c", "view/fm_cvbs_demod.c", "view/picture.c", "-lm", "-lpthread", "-o", exe], { cwd: root });
  for (const [kind, height] of [["ntsc", "240"], ["pal", "288"], ["idle", "0"]] as const) {
    const input = kind === "idle" ? Buffer.alloc(3840000) : execFileSync(signal, [kind], { maxBuffer: limit });
    execFileSync(exe, [height], { input, timeout: 10000 });
  }
});
