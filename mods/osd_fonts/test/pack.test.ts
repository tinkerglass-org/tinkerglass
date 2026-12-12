// osd_fonts' atlas code (dpf.h) as the mod runs it, built for this machine (driver.c; with
// TG_ASAN=1 under ASan, see host/testing.ts): every preset passes the check the mod makes before
// it hands a stream to the engine, and damaged or wrong files fail it without a read past the file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ccSanitized, hostC } from "../../../host/testing.ts";
import { tmpDir } from "../../../host/leftovers.ts";
import { ATLASES, buildFcFile, gridGlyphs } from "../web/atlas.ts";
import { lzwDecode } from "../web/dpf.ts";
import { decodeMcm } from "../web/fontsheet.ts";
import generate from "../presets.ts";

const { after, before, test } = hostC;

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = tmpDir("osd_fonts-");
const BIN = join(TMP, "dpf");
const PRESETS: Record<string, string> = {};
before(() => {
  ccSanitized(BIN, resolve(HERE, "driver.c"), ["-O1", "-g", "-Wall", "-Wextra", "-Werror", "-std=gnu11"]);
  for (const [name, bytes] of Object.entries(generate(resolve(HERE, "..")))) {
    PRESETS[name] = join(TMP, name);
    writeFileSync(PRESETS[name], bytes);
  }
});
after(() => rmSync(TMP, { recursive: true, force: true }));

function run(...cmds: string[][]): string[] {
  const out = execFileSync(BIN, { input: cmds.map((c) => c.join("\t")).join("\n") + "\n", maxBuffer: 1 << 26 }).toString();
  return out.split("--\n").slice(0, -1).map((b) => b.trim());
}

const write = (name: string, b: Uint8Array) => {
  const file = join(TMP, name);
  writeFileSync(file, b);
  return file;
};

/** header fields of sheet i */
const sheetAt = (b: Buffer, i: number) => ({
  off: b.readUInt32LE(8 + 64 * i + 44),
  end: i + 1 < b.readUInt16LE(6) ? b.readUInt32LE(8 + 64 * (i + 1) + 44) : b.length,
  w: b.readUInt16LE(8 + 64 * i + 36), h: b.readUInt16LE(8 + 64 * i + 38),
});

test("every preset is usable for its own flight controller, and only for it", () => {
  const names = Object.keys(PRESETS);
  assert.equal(names.length, 11);
  const answers = run(...names.flatMap((n) => [["atlas", PRESETS[n], "bf"], ["atlas", PRESETS[n], "inav"]]));
  names.forEach((n, i) => {
    const fc = n.split("-")[0];
    assert.deepEqual(answers.slice(2 * i, 2 * i + 2), fc === "bf" ? ["ok", "bad"] : ["bad", "ok"], n);
  });
});

test("a file the app builds from an upload is usable", () => {
  const mcm = gridGlyphs(decodeMcm(readFileSync(resolve(HERE, "../fonts/betaflight/clarity.mcm"))), false);
  const file = write("uploaded-bf.dpf", buildFcFile("bf", mcm));
  assert.deepEqual(run(["parse", file], ["atlas", file, "bf"]), ["ok 2", "ok"]);
});

test("damaged or wrong files are refused", () => {
  const bf = readFileSync(PRESETS["bf-betaflight.dpf"]);
  const inav = readFileSync(PRESETS["inav-inav.dpf"]);
  const edit = (src: Buffer, f: (b: Buffer) => void) => { const b = Buffer.from(src); f(b); return b; };
  const s0 = sheetAt(bf, 0), s1 = sheetAt(bf, 1);
  const cases: [string, Buffer][] = [
    ["short", bf.subarray(0, 60)],
    ["magic", edit(bf, (b) => b.write("DPF2", 0))],
    ["offset past the end", edit(bf, (b) => b.writeUInt32LE(b.length + 4, 8 + 44))],
    ["grid that is not whole cells", edit(bf, (b) => b.writeUInt16LE(577, 8 + 36))],
    ["the file cut short", bf.subarray(0, bf.length - 100)],
    ["one sheet only", edit(bf, (b) => b.writeUInt16LE(1, 6))],
    ["a sheet renamed", edit(bf, (b) => b.write("MxDisplayPortBFHDFonX", 8))],
    ["HD and Auto swapped in the names", edit(bf, (b) => { b.write("MxDisplayPortBFAutoFont\0", 8); b.write("MxDisplayPortBFHDFont\0\0\0", 8 + 64); })],
    ["a stream off its word boundary", Buffer.concat([edit(bf, (b) => { b.writeUInt32LE(s1.off + 1, 8 + 64 + 44); }).subarray(0, s1.off), Buffer.of(0), bf.subarray(s1.off)])],
    ["the end of a stream overwritten", (() => {
      // the HD sheet's stream with its last word replaced by END at the start: too few bytes
      const b = Buffer.from(bf);
      b.fill(0, s0.end - 64, s0.end);
      return b;
    })()],
    ["an INAV file whose rows are BF's", edit(inav, (b) => { b.writeUInt16LE(10, 8 + 42); b.writeUInt16LE(540, 8 + 38); })],
  ];
  const answers = run(...cases.flatMap(([name, b]) => {
    const file = write(`${name.replace(/\W+/g, "_")}.dpf`, b);
    return [["atlas", file, name.startsWith("an INAV") ? "inav" : "bf"]];
  }));
  cases.forEach(([name], i) => assert.equal(answers[i], "bad", name));
});

test("a stream must yield exactly the frame and then end", () => {
  const bf = readFileSync(PRESETS["bf-betaflight.dpf"]);
  const file = PRESETS["bf-betaflight.dpf"];
  const { off, end, w, h } = sheetAt(bf, 0);
  const want = w * h * 4, len = end - off;
  const answers = run(
    ["stream", file, String(off), String(len), String(want)],
    ["stream", file, String(off), String(len), String(want - 4)],    // more data where END belongs
    ["stream", file, String(off), String(len), String(want + 4)],    // ends early
    ["stream", file, String(off), String(len - 4), String(want)],    // cut before END
    ["stream", file, String(off), "0", String(want)],
  );
  assert.deepEqual(answers, ["ok", "bad", "bad", "bad", "bad"]);
});

test("whatever a damaged stream holds, the check never passes one the decoder cannot use", () => {
  // Bit flips and cuts all over an INAV Auto stream; the driver copies each to a buffer of exactly
  // its length, so with TG_ASAN=1 any read past it aborts. Whenever the check says ok, the stream
  // decodes to exactly the frame.
  const inav = readFileSync(PRESETS["inav-inav.dpf"]);
  const { off, end, w, h } = sheetAt(inav, 1);
  const stream = inav.subarray(off, end), want = w * h * 4;
  let seed = 7;
  const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
  const variants: Buffer[] = [];
  for (let k = 0; k < 120; k++) {
    const b = Buffer.from(stream.subarray(0, k % 3 === 0 ? 4 * rnd(stream.length / 4) : stream.length));
    for (let f = 0; f < 1 + (k % 4); f++) if (b.length) b[rnd(b.length)] ^= 1 << rnd(8);
    variants.push(b);
  }
  const cmds = variants.map((b, i) => ["stream", write(`v${i}.bin`, b), "0", String(b.length), String(want)]);
  const answers = run(...cmds);
  let ok = 0;
  answers.forEach((a, i) => {
    assert.match(a, /^(ok|bad)$/);
    if (a === "ok") { ok++; assert.equal(lzwDecode(variants[i], want).length, want, `variant ${i}`); }
  });
  assert.ok(ok < variants.length, "damage is noticed");
});

test("a file replaced at the same path is loaded again, a removed one is not served", () => {
  // What bf_font=uploaded does when a new <data>/osd_fonts-bf.dpf arrives: a settings change loads
  // the path again. An unchanged file is the cached entry; new bytes are a new pack, even at the
  // same size written within the same second, and a file that is gone is no pack.
  const fnv = (b: Buffer) => b.reduce((h, v) => Math.imul(h ^ v, 16777619) >>> 0, 2166136261).toString(16).padStart(8, "0");
  const fileA = PRESETS["bf-clarity.dpf"], fileB = PRESETS["bf-atkinson.dpf"];
  const a = readFileSync(fileA), b = readFileSync(fileB);
  const b2 = Buffer.from(b);
  b2[b2.length - 9] ^= 0x40;                                     // same size, one stream byte apart
  const fileB2 = write("atkinson-flipped.dpf", b2);
  const up = join(TMP, "osd_fonts-bf.dpf");
  const as = (state: string, buf: Buffer) => `${state} ${buf.length} ${fnv(buf)}`;

  const flips = Array.from({ length: 40 }, (_, i) => (i % 2 ? fileB2 : fileB));
  const answers = run(
    ["put", fileA, up], ["load", up], ["load", up],
    ["put", fileB, up], ["load", up],
    ["put", fileB2, up], ["load", up],
    ...flips.flatMap((f) => [["put", f, up], ["load", up]]),
    ["rm", up], ["load", up],
    ["put", fileB, up], ["load", up],
    ["load", PRESETS["inav-inav.dpf"]], ["load", PRESETS["inav-inav.dpf"]],
  );
  const loads = answers.filter((x) => x !== "ok");
  assert.equal(loads.length, answers.length - (3 + flips.length + 2), "every put and rm succeeded");
  assert.equal(loads[0], as("loaded", a));
  assert.equal(loads[1], as("cached", a), "an unchanged file is the same entry");
  assert.equal(loads[2], as("loaded", b), "a replaced file is served with its new bytes");
  assert.equal(loads[3], as("loaded", b2), "a change that keeps the size is seen too");
  flips.forEach((f, i) => assert.equal(loads[4 + i], as("loaded", f === fileB2 ? b2 : b), `replacement ${i + 1} (past the table's 32 entries)`));
  assert.equal(loads[4 + flips.length], "none", "a removed upload is not served");
  assert.equal(loads[5 + flips.length], as("loaded", b), "and an upload after it is");
  const inav = readFileSync(PRESETS["inav-inav.dpf"]);
  assert.deepEqual(loads.slice(6 + flips.length), [as("loaded", inav), as("cached", inav)]);
});

test("the check knows the four stock atlases the host builds", () => {
  // dpf.h's table and web/atlas.ts' must agree; the driver prints nothing of it, so read the source
  const src = readFileSync(resolve(HERE, "../dpf.h"), "utf8");
  for (const fc of ["bf", "inav"] as const) {
    for (const a of ATLASES[fc]) {
      assert.match(src, new RegExp(`\\{ "${a.name}", FC_${fc.toUpperCase()}, ${a.cw}, ${a.ch}, ${a.rows} \\}`), a.name);
    }
  }
});
