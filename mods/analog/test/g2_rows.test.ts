// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
    // Displace about one phase sample in 32. Its two adjacent steps
    // change in opposite directions, with no lasting phase offset.
    let seed = 1493721, previous = 0;
    const clicks = input.map(step => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const error = (seed & 255) < 8 ? (seed >>> 8) & 255 : 0;
      const changed = step + error - previous;
      previous = error;
      return changed;
    });
    execFileSync(decode, [height, "0", "0", "impulses"], { input: clicks, timeout: 10000 });
    for (const tint of ["grey", "opposite"]) {
      const bars = execFileSync(signal, [standard, tint], { maxBuffer: limit });
      const checked = execFileSync(decode, [height, "0", "0", tint], { input: bars, encoding: "utf8", timeout: 10000 });
      assert.match(checked, /discarded=0/);
    }
    for (const mode of ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]) run(mode);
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

test("experimental NTSC replay recovers fresh fields, colour and moving corner strokes", () => {
  const exe = join(dir, "weak");
  execFileSync("cc", ["-std=gnu11", "-O3", "-ffp-contract=off", "-DTG_RECEIVER_LAYOUT=2",
    "test/g2_weak_replay.c", "pigeon/weak.c", "pigeon/receiver.c", "view/picture.c",
    "-lm", "-lpthread", "-o", exe], { cwd: root });
  const width = 1440, pixels = width * 1080, size = pixels * 3 / 2;
  const fixture = (...args: string[]) => execFileSync(signal, args, { maxBuffer: limit });
  const replay = (input: Buffer) => execFileSync(exe, ["--nv12"], {
    input, timeout: 20000, maxBuffer: 16 * size, stdio: ["pipe", "pipe", "pipe"],
  });
  const osd = fixture("ntsc", "osd");
  execFileSync(exe, ["--self-test"], { input: osd.subarray(0, 1050000), timeout: 10000, stdio: ["pipe", "pipe", "pipe"] });
  for (const invalid of [Buffer.alloc(limit), fixture("pal"), fixture("ntsc", "horizontal")]) {
    assert.equal(replay(invalid).length, 0);
  }
  const check = (input: Buffer, kind: string) => {
    const image = replay(input);
    assert.equal(image.length, 13 * size);
    for (let i = 0; i < 13; ++i) {
      const at = i * size, center = at + pixels + 240 * width + 600;
      const cb = image[center] - 128, cr = image[center + 1] - 128;
      if (kind === "osd" || kind === "opposite") {
        const sign = kind === "osd" ? 1 : -1;
        assert.ok(sign * cb < -12 && sign * cr > 17);
      } else {
        const tolerance = kind === "grey" ? 3 : 0;
        for (let j = at + pixels; j < at + size; ++j) {
          if (Math.abs(image[j] - 128) > tolerance) assert.fail(kind + " unexpected tint");
        }
      }
      if (kind !== "osd") continue;
      const luma = (x: number, y: number) => image[at + Math.floor((y + .5) * 1080 / 240) * width +
        Math.floor((x + .5) * width / 520)];
      for (const x of [26, 474]) for (const y of [8, 216]) {
        assert.ok(luma(x, y + 2) > 155 && luma(x, y + 5) < 95);
        const on = x === 474 && y === 8 && Math.floor((i + 1) / 3) % 2 === 1;
        assert.ok(on ? luma(x, y + 8) > 170 : luma(x, y + 8) < 80);
      }
    }
    return image;
  };
  check(osd, "osd");
  for (const mode of ["opposite", "grey", "faded"]) check(fixture("ntsc", mode), mode);

  // Interpolating a half-rate input leaves a second carrier close to
  // the NTSC burst. Check colour variation inside a flat patch, not just
  // the mean hue. The original corner strokes must also survive.
  // Each low-rate sample spans TWO phase increments. Dropping every
  // other increment instead would overestimate the burst amplitude.
  const interpolatedSteps = (source: Buffer) => {
    const result = Buffer.alloc(source.length);
    const step = (j: number) => (source.readInt8(j) + source.readInt8(j + 1)) / 2;
    for (let j = 0; j < source.length; j += 2) {
      const a = step(j), b = step((j + 2) % source.length);
      result.writeInt8(Math.round(a), j);
      result.writeInt8(Math.round((a + b) / 2), j + 1);
    }
    return result;
  };
  check(interpolatedSteps(fixture("ntsc", "faded")), "faded");
  const interpolated = check(interpolatedSteps(osd), "osd");
  for (let f = 0; f < 13; ++f) {
    const at = f * size + pixels;
    for (let y = 90; y < 450; y += 5) for (let x = 220; x < 820; x += 6) {
      const p = at + y * width + x;
      if (Math.abs(interpolated[p] - 106) > 6 || Math.abs(interpolated[p + 1] - 149) > 6)
        assert.fail("colour ripple on a flat patch");
    }
  }

  // A complete, bracketed duplicate with a one-code mismatch on each byte.
  // Use a noisy source so that repeat detection cannot rely on byte equality.
  let seed = 217;
  const noisy = osd.map(value => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return value + (seed >>> 24) % 151 - 75;
  });

  const insert = 256 * 2345;
  const copy = noisy.subarray(insert - 46080, insert).map(v => v + 1);
  const repeated = Buffer.concat([noisy.subarray(0, insert), copy, noisy.subarray(insert)]);
  const weak = check(noisy, "weak");
  assert.equal(weak.length, 13 * size);
  const recovered = replay(repeated);
  assert.equal(recovered.length, weak.length);
  assert.ok(weak.equals(recovered), "duplicate time changed pixels");
  const cut = Buffer.concat([osd.subarray(0, 730000), Buffer.alloc(900000)]);
  assert.equal(replay(cut).length, size, "discard the field with a silent lower section");
  const restart = Buffer.concat([osd.subarray(0, 1110000), Buffer.alloc(2000000), osd.subarray(0, 1400000)]);
  const restarted = spawnSync(exe, ["--nv12"], { input: restart, timeout: 10000, maxBuffer: 8 * size });
  const log = restarted.stderr.toString();
  assert.equal(restarted.status, 0, log);
  assert.match(log, /fields=7 ready=3 discarded=1 expirations=1/);
  assert.deepEqual([...log.matchAll(/streak=(\d+)/g)].map(m => Number(m[1])), [1, 2, 3, 1, 2, 3, 3]);
  // Recover the fourth field before the recording ends. The timer
  // restarts dark and changes on the third field in each segment.
  assert.equal(restarted.stdout.length, 7 * size);
  assert.deepEqual(Array.from({ length: 7 }, (_, i) => restarted.stdout[i * size + 72 * width + 1315] > 125),
    [false, false, true, false, false, true, true]);
});
