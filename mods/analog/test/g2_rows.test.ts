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
    for (const tint of ["grey", "opposite"]) {
      const bars = execFileSync(signal, [standard, tint], { maxBuffer: limit });
      const checked = execFileSync(decode, [height, "0", "0", tint], { input: bars, encoding: "utf8", timeout: 10000 });
      assert.match(checked, /discarded=0/);
    }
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

test("line timing checks the next block independently and never counts a field", () => {
  const exe = join(dir, "line-probe"), block = 3 * 23040;
  execFileSync("cc", ["-std=c11", "-O2", "test/g2_line_probe.c", "-lm", "-o", exe], { cwd: root });
  const probe = (input: Buffer) => execFileSync(exe, { input, encoding: "utf8", timeout: 10000 })
    .trim().split("\n").slice(1).map(row => row.split(","));
  for (const kind of ["ntsc", "pal"]) {
    const input = execFileSync(signal, [kind], { maxBuffer: limit });
    const rows = probe(input);
    assert.equal(rows.length, 2 * Math.floor(input.length / (2 * block)));
    for (const [i, [offset, standard, , , , held]] of rows.entries()) {
      assert.equal(Number(offset), Math.floor(i / 2) * 2 * block);
      assert.ok(standard === kind ? Number(held) > .6 : Number(held) < .25);
    }
    const one = Buffer.concat([input.subarray(0, block), Buffer.alloc(block)]);
    const result = probe(one).find(row => row[1] === kind)!;
    assert.ok(Number(result[4]) > .6 && Math.abs(Number(result[5])) < 1e-8);
  }
  assert.throws(() => probe(Buffer.alloc(2 * block - 1)));
});

test("every possible truncated PRW1 tail preserves the next complete field", () => {
  const exe = join(dir, "resync");
  execFileSync("cc", ["-std=c11", "-O2", "-DTG_RECEIVER_LAYOUT=2",
    "test/g2_resync_test.c", "pigeon/receiver.c", "-o", exe], { cwd: root });
  execFileSync(exe, { timeout: 20000 });
});
