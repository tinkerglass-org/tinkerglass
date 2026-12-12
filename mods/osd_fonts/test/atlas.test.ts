// The host's atlas builder (web/atlas.ts) and the bundled presets (presets.ts): placement and
// scaling per source kind, which source fills which code, colour kept, and the presets built from
// the real sources in fonts/.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ATLASES, buildAtlas, gridGlyphs, INAV_SYMBOL_SLOTS, resample, sheetGlyphs, type Fc, type Glyphs } from "../web/atlas.ts";
import { readSheets, type Sheet } from "../web/dpf.ts";
import { decodeGlyphFolder, type CellGrid } from "../web/fontsheet.ts";
import generate, { PRESETS } from "../presets.ts";
import { validateManifest } from "../../../host/core/src/mod/manifest.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const MOD = resolve(HERE, "..");

/** A grid whose every pixel says which code and pixel it is, coloured and half transparent. */
function grid(cw: number, ch: number, count = 256, has = (_: number) => true): CellGrid {
  const art = (code: number) => {
    const px = new Uint8Array(cw * ch * 4);
    for (let i = 0; i < cw * ch; i++) px.set([code & 0xff, i & 0xff, (i * 7) & 0xff, 128 + (code % 100)], i * 4);
    return px;
  };
  return { format: "sheet", cw, ch, count, skipped: [], has: (c) => c > 0 && has(c), cell: (c) => (c > 0 && has(c) ? art(c) : new Uint8Array(cw * ch * 4)) };
}

const cellOf = (s: Sheet, code: number) => sheetGlyphs([s], false).cell(code, s.cw, s.ch)!;
const px = (cell: Uint8Array, cw: number, x: number, y: number) => [...cell.subarray((y * cw + x) * 4, (y * cw + x) * 4 + 4)];

test("MAX7456 art is scaled 3x, at the top of an HD cell and on the Auto cell's baseline", () => {
  const g = gridGlyphs(grid(12, 18), false);
  const hd = g.cell(5, 36, 54)!, auto = g.cell(5, 44, 66)!;
  const src = grid(12, 18).cell(5);
  for (let y = 0; y < 18; y++) {
    for (let x = 0; x < 12; x++) {
      const want = px(src, 12, x, y);
      for (let k = 0; k < 9; k++) {
        assert.deepEqual(px(hd, 36, x * 3 + (k % 3), y * 3 + Math.floor(k / 3)), want);
        assert.deepEqual(px(auto, 44, 4 + x * 3 + (k % 3), 12 + y * 3 + Math.floor(k / 3)), want);
      }
    }
  }
  assert.deepEqual(px(auto, 44, 3, 30), [0, 0, 0, 0], "left of the art");
  assert.deepEqual(px(auto, 44, 20, 11), [0, 0, 0, 0], "above the art");
});

test("art at the cell's size is copied, antialiased art is resampled to the whole cell", () => {
  const g36 = grid(36, 54);
  assert.deepEqual(gridGlyphs(g36, true).cell(7, 36, 54), g36.cell(7));
  const auto = gridGlyphs(g36, true).cell(7, 44, 66)!;
  assert.equal(auto.length, 44 * 66 * 4);
  assert.ok(gridGlyphs(grid(24, 36), false).cell(7, 36, 54)!.every((v, i) => i % 4 !== 3 || v > 0), "fills the cell");
});

test("resampling keeps a flat colour, and transparent pixels do not darken the edge", () => {
  const src = new Uint8Array(36 * 54 * 4);
  for (let i = 0; i < 36 * 54; i++) if (i % 36 < 18) src.set([200, 40, 10, 255], i * 4);
  const out = resample(src, 36, 54, 44, 66);
  for (let i = 0; i < 44 * 66; i++) {
    if (!out[i * 4 + 3]) { assert.deepEqual([...out.subarray(i * 4, i * 4 + 3)], [0, 0, 0]); continue; }
    assert.deepEqual([...out.subarray(i * 4, i * 4 + 3)], [200, 40, 10], `pixel ${i}`);
  }
  const flat = new Uint8Array(24 * 36 * 4);
  for (let i = 0; i < 24 * 36; i++) flat.set([90, 180, 255, 77], i * 4);
  assert.ok(resample(flat, 24, 36, 44, 66).every((v, i) => v === [90, 180, 255, 77][i % 4]));
});

test("an atlas takes the text slots from the typeface, everything else from the symbols", () => {
  const symbols = gridGlyphs(grid(36, 54, 512), true);
  const textArt = grid(36, 54, 256);
  const text: Glyphs = { inav: false, cell: (c, cw, ch) => (cw === 36 && ch === 54 ? textArt.cell(c).map((v, i) => (i % 4 === 0 ? 255 - v : v)) : null) };
  const from = (s: Sheet, code: number) => (cellOf(s, code)[0] === (code & 0xff) ? "symbols" : "text");
  const bf = buildAtlas("bf", ATLASES.bf[0], symbols, text);
  assert.deepEqual([bf.w, bf.h, bf.rows], [576, 540, 10]);
  for (let code = 1; code < 160; code++) assert.equal(from(bf, code), code >= 0x20 && code <= 0x5f ? "text" : "symbols", `BF 0x${code.toString(16)}`);
  const inav = buildAtlas("inav", ATLASES.inav[0], symbols, text);
  assert.deepEqual([inav.w, inav.h, inav.rows], [576, 1728, 32]);
  for (const code of INAV_SYMBOL_SLOTS) assert.equal(from(inav, code), "symbols", `INAV keeps its symbol at 0x${code.toString(16)}`);
  assert.equal(from(inav, 0x41), "text");
  // a typeface in INAV's code map has symbols in those slots, so the BF canvas does not take them
  const inavText = gridGlyphs(grid(36, 54, 512), true);
  const bf2 = buildAtlas("bf", ATLASES.bf[0], gridGlyphs(grid(36, 54, 256, () => true), false), { ...inavText, cell: (c, cw, ch) => inavText.cell(c, cw, ch)!.map((v, i) => (i % 4 === 0 ? 255 - v : v)) });
  for (const code of INAV_SYMBOL_SLOTS) assert.equal(from(bf2, code), "symbols");
});

test("code 0 is blank, colour is kept, and invisible pixels carry no colour", () => {
  const s = buildAtlas("bf", ATLASES.bf[1], gridGlyphs(grid(44, 66, 256), false));
  assert.ok(cellOf(s, 0).every((v) => v === 0), "code 0");
  assert.deepEqual(cellOf(s, 9), grid(44, 66).cell(9), "a cell as drawn, partial alpha and colour included");
  const missing = buildAtlas("bf", ATLASES.bf[0], gridGlyphs(grid(36, 54, 256, (c) => c !== 9), false));
  assert.ok(cellOf(missing, 9).every((v) => v === 0), "a code the source lacks is transparent");
  for (let i = 0; i < s.rgba.length; i += 4) if (!s.rgba[i + 3]) assert.equal(s.rgba[i] | s.rgba[i + 1] | s.rgba[i + 2], 0);
});

test("INAV's 36x54 set defines 419 codes, the multi-code files included", () => {
  const dir = join(MOD, "fonts/inav/36x54");
  const g = decodeGlyphFolder(readdirSync(dir).map((name) => ({ name, bytes: readFileSync(join(dir, name)) })));
  assert.deepEqual([g.cw, g.ch, g.count, g.skipped.length], [36, 54, 512, 0]);
  assert.equal(Array.from({ length: 512 }, (_, c) => g.has(c)).filter(Boolean).length, 419);
});

test("every preset is a file of its flight controller's two atlases at the stock sizes", () => {
  const files = generate(MOD);
  assert.deepEqual(Object.keys(files).sort(), [...PRESETS.bf.map((n) => `bf-${n}.dpf`), ...PRESETS.inav.map((n) => `inav-${n}.dpf`)].sort());
  for (const [file, bytes] of Object.entries(files)) {
    const fc = file.split("-")[0] as Fc;
    const sheets = readSheets(bytes);
    assert.deepEqual(sheets.map((s) => [s.name, s.w, s.h]), ATLASES[fc].map((a) => [a.name, a.cw * 16, a.ch * a.rows]), file);
    assert.ok(sheets.every((s) => s.rgba.some((v, i) => i % 4 === 0 && v > 0 && v < 255) || fc === "bf"), `${file}: colour survives`);
  }
});

// ---- the presets as built ------------------------------------------------------------------

// Locked when the old composed packs were removed: then, with the outline off, every preset's
// coverage equalled theirs except INAV's 122 codes from multi-code files and 0x22/0x24/0x27
// (which the old packs lacked or blanked) and rounding in the Auto cells resampled from 36x54
// (at most 29 of 255, 0.17 on average). A change here changes what the goggles show.
const LOCKED: Record<string, string> = {
  "bf-betaflight.dpf": "92ddd7fc78b8ab2c",
  "bf-clarity.dpf": "9e7eef14b4308550",
  "bf-default.dpf": "7a28c0be7d78b26b",
  "bf-bold.dpf": "9887f4cc0bf410b1",
  "bf-digital.dpf": "c27681044fc592de",
  "bf-large.dpf": "0204f35b1161771e",
  "bf-vision.dpf": "0ecc327fa35241bc",
  "bf-inav.dpf": "8bc1c95b28dec24c",
  "bf-atkinson.dpf": "39eec1717473e96b",
  "inav-inav.dpf": "3a33c7014a45218a",
  "inav-atkinson.dpf": "a7f582fdbafd1865",
};

test("the presets are the ones checked against the old packs", () => {
  const files = generate(MOD);
  assert.deepEqual(Object.fromEntries(Object.entries(files).map(([n, b]) => [n, createHash("sha256").update(b).digest("hex").slice(0, 16)])), LOCKED);
});

test("the settings offer exactly the presets, dji and uploaded", () => {
  const m = validateManifest(JSON.parse(readFileSync(join(MOD, "mod.json"), "utf8")));
  assert.deepEqual(m.config?.bf_font?.options, ["dji", ...PRESETS.bf, "uploaded"]);
  assert.deepEqual(m.config?.inav_font?.options, ["dji", ...PRESETS.inav, "uploaded"]);
  assert.equal(m.config?.bf_font?.default, "dji");
  assert.equal(m.config?.inav_font?.default, "dji");
  assert.equal(m.build?.generate, "presets.ts");
  assert.deepEqual([m.data?.bf_pack?.file, m.data?.inav_pack?.file], ["osd_fonts-bf.dpf", "osd_fonts-inav.dpf"]);
});
