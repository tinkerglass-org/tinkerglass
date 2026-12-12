// The source decoders (web/fontsheet.ts) and the PNG decoder under them (host/core/src/png.ts):
// every fixture is built here, offline. Pixels are asymmetric, coloured and partly transparent
// (200,30,10,128 and friends), so a swapped axis, a wrong stride, premultiplication or ink forced
// to white all show up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { zlibSync } from "fflate";
import { crc32, decodePng, encodePng } from "../../../host/core/src/png.ts";
import { decodeGlyphFolder, decodeMcm, decodeSheetPng, sheetGeometry, type CellGrid } from "../web/fontsheet.ts";

// ---- fixture builders ----------------------------------------------------------------------------

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** A PNG the way real encoders write them: row filters cycling through 0-4, image data split
 *  over several IDAT chunks, optional palette/tRNS. `px` is the packed pixel rows (no filter byte). */
function rawPng(w: number, h: number, type: number, depth: number, px: Uint8Array,
                extra: { plte?: Uint8Array; trns?: Uint8Array; interlace?: number } = {}): Uint8Array {
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[type];
  const bpp = Math.max(1, (channels * depth) >> 3);
  const stride = Math.ceil((w * channels * depth) / 8);
  const raw = new Uint8Array(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    const f = y % 5;
    raw[y * (stride + 1)] = f;
    for (let i = 0; i < stride; i++) {
      const x = px[y * stride + i];
      const a = i >= bpp ? px[y * stride + i - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + i] : 0;
      const c = i >= bpp && y > 0 ? px[(y - 1) * stride + i - bpp] : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = b;
      else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      raw[y * (stride + 1) + 1 + i] = (x - pred) & 0xff;
    }
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, w);
  v.setUint32(4, h);
  ihdr[8] = depth;
  ihdr[9] = type;
  ihdr[12] = extra.interlace ?? 0;
  const z = zlibSync(raw);
  const third = Math.ceil(z.length / 3);
  const parts = [chunk("IHDR", ihdr)];
  if (extra.plte) parts.push(chunk("PLTE", extra.plte));
  if (extra.trns) parts.push(chunk("tRNS", extra.trns));
  for (let i = 0; i < z.length; i += third) parts.push(chunk("IDAT", z.subarray(i, i + third)));
  parts.push(chunk("IEND", new Uint8Array(0)));
  const out = new Uint8Array(8 + parts.reduce((n, p) => n + p.length, 0));
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let at = 8;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** A recognisable cell for `code`: its colour and alpha depend on the code, and one pixel at the
 *  top left and one off-centre bottom right are marked, so a flipped or shifted cell fails. */
function cellArt(code: number, cw: number, ch: number): Uint8Array {
  const c = new Uint8Array(cw * ch * 4);
  const ink = [200, 30 + (code % 200), 10 + (code >> 4), 128];
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const o = (y * cw + x) * 4;
      if ((x + y + code) % 3 === 0) c.set(ink, o);
    }
  }
  c.set([1, 2, 3, 255], 0);
  c.set([250, 251, 252, 7], ((ch - 2) * cw + cw - 3) * 4);
  return c;
}

/** A sheet image: `pages` columns of `rows` cells, code = page*rows + row. */
function sheetImage(cw: number, ch: number, pages: number, rows: number): { w: number; h: number; rgba: Uint8Array } {
  const w = cw * pages, h = ch * rows;
  const rgba = new Uint8Array(w * h * 4);
  for (let p = 0; p < pages; p++) {
    for (let r = 0; r < rows; r++) {
      const art = cellArt(p * rows + r, cw, ch);
      for (let y = 0; y < ch; y++) rgba.set(art.subarray(y * cw * 4, (y + 1) * cw * 4), ((r * ch + y) * w + p * cw) * 4);
    }
  }
  return { w, h, rgba };
}

const transparent = (cell: Uint8Array) => cell.every((v) => v === 0);

/** One .mcm glyph: 64 lines; `pixel(x, y)` gives the 2-bit level of each of the 12x18 pixels. */
function mcmGlyph(pixel: (x: number, y: number) => number): string[] {
  const lines: string[] = [];
  for (let b = 0; b < 64; b++) {
    let v = 0;
    for (let k = 0; k < 4; k++) {
      const i = b * 4 + k;
      v = (v << 2) | (b < 54 ? pixel(i % 12, Math.floor(i / 12)) : 1);
    }
    lines.push(v.toString(2).padStart(8, "0"));
  }
  return lines;
}

function mcmFile(glyphs: number, eol = "\n"): string {
  const lines = ["MAX7456"];
  for (let g = 0; g < glyphs; g++) {
    // glyph g: a white column at x = g % 12, a black pixel at (11, 17 - g % 18), rest transparent
    lines.push(...mcmGlyph((x, y) => (x === g % 12 ? 2 : x === 11 && y === 17 - (g % 18) ? 0 : (x + y) % 2 ? 1 : 3)));
  }
  return lines.join(eol) + eol;
}

const px = (grid: CellGrid, code: number, x: number, y: number) => {
  const o = (y * grid.cw + x) * 4;
  return [...grid.cell(code).subarray(o, o + 4)];
};

// ---- PNG -----------------------------------------------------------------------------------------

test("png: RGBA with every row filter and split IDATs decodes exactly", () => {
  const img = sheetImage(7, 5, 2, 3);           // 14x15, odd sizes on purpose
  const back = decodePng(rawPng(img.w, img.h, 6, 8, img.rgba));
  assert.equal(back.w, 14);
  assert.equal(back.h, 15);
  assert.deepEqual(back.rgba, img.rgba);
});

test("png: round-trips the repo's own encoder", () => {
  const img = sheetImage(5, 4, 3, 2);
  assert.deepEqual(decodePng(encodePng(img.w, img.h, img.rgba)).rgba, img.rgba);
});

test("png: RGB, grey, grey+alpha and palettes (8 and 2 bit, with tRNS) expand to RGBA", () => {
  const rgb = decodePng(rawPng(2, 1, 2, 8, Uint8Array.of(10, 20, 30, 1, 2, 3), { trns: Uint8Array.of(0, 1, 0, 2, 0, 3) }));
  assert.deepEqual([...rgb.rgba], [10, 20, 30, 255, 1, 2, 3, 0]);
  const grey = decodePng(rawPng(2, 1, 0, 8, Uint8Array.of(9, 200)));
  assert.deepEqual([...grey.rgba], [9, 9, 9, 255, 200, 200, 200, 255]);
  const ga = decodePng(rawPng(1, 1, 4, 8, Uint8Array.of(77, 33)));
  assert.deepEqual([...ga.rgba], [77, 77, 77, 33]);
  const plte = Uint8Array.of(0, 0, 0, 200, 30, 10, 255, 255, 255, 5, 6, 7);
  const pal8 = decodePng(rawPng(3, 1, 3, 8, Uint8Array.of(1, 0, 2), { plte, trns: Uint8Array.of(0, 128) }));
  assert.deepEqual([...pal8.rgba], [200, 30, 10, 128, 0, 0, 0, 0, 255, 255, 255, 255]);
  const pal2 = decodePng(rawPng(5, 1, 3, 2, Uint8Array.of(0b01001011, 0b00000000), { plte, trns: Uint8Array.of(0, 128) }));
  assert.deepEqual([...pal2.rgba], [200, 30, 10, 128, 0, 0, 0, 0, 255, 255, 255, 255, 5, 6, 7, 255, 0, 0, 0, 0]);
});

test("png: unsupported and damaged files are refused with a reason", () => {
  const good = rawPng(2, 2, 6, 8, new Uint8Array(16).fill(9));
  assert.throws(() => decodePng(Uint8Array.of(1, 2, 3)), /not a PNG/);
  assert.throws(() => decodePng(good.subarray(0, good.length - 20)), /truncated/);
  assert.throws(() => decodePng(rawPng(2, 2, 6, 16, new Uint8Array(32))), /bit depth 16/);
  assert.throws(() => decodePng(rawPng(2, 2, 6, 8, new Uint8Array(16), { interlace: 1 })), /interlaced/);
  assert.throws(() => decodePng(rawPng(2, 1, 3, 8, Uint8Array.of(0, 1))), /without PLTE/);
});

// ---- sheet PNG -----------------------------------------------------------------------------------

test("sheet: msp-osd layout, 36x54, pages side by side, code = page*256 + row", () => {
  const img = sheetImage(36, 54, 2, 256);
  const grid = decodeSheetPng(encodePng(img.w, img.h, img.rgba));
  assert.equal(grid.format, "sheet");
  assert.deepEqual([grid.cw, grid.ch, grid.count], [36, 54, 512]);
  for (const code of [1, 0x41, 255, 256, 300, 511]) {
    assert.deepEqual(grid.cell(code), cellArt(code, 36, 54), `code ${code}`);
    assert.ok(grid.has(code));
  }
  assert.ok(transparent(grid.cell(0)), "cell 0 is blank even though the sheet drew one");
  assert.equal(grid.has(0), false);
  assert.throws(() => grid.cell(512), /outside 0\.\.511/);
});

test("sheet: colour and partial alpha are kept as drawn (not premultiplied, not whitened)", () => {
  const img = sheetImage(24, 36, 1, 256);
  const grid = decodeSheetPng(encodePng(img.w, img.h, img.rgba));
  const code = 7;
  const art = cellArt(code, 24, 36);
  const o = art.findIndex((_, i) => i % 4 === 3 && art[i] === 128) - 3;
  assert.deepEqual([...grid.cell(code).subarray(o, o + 4)], [200, 37, 10, 128]);
  assert.deepEqual(px(grid, code, 21, 34), [250, 251, 252, 7]);
});

test("sheet: 24x36 (msp-osd _hd), 12x18 and Walksnail's single 512-glyph column", () => {
  assert.deepEqual(sheetGeometry(96, 9216), { cw: 24, ch: 36, cols: 4, rows: 256 });      // font_btfl_hd.png
  assert.deepEqual(sheetGeometry(144, 13824), { cw: 36, ch: 54, cols: 4, rows: 256 });    // font_btfl.png
  assert.deepEqual(sheetGeometry(24, 18432), { cw: 24, ch: 36, cols: 1, rows: 512 });     // INAV7_*_24.png
  assert.deepEqual(sheetGeometry(12, 4608), { cw: 12, ch: 18, cols: 1, rows: 256 });
  const img = sheetImage(24, 36, 1, 512);
  const grid = decodeSheetPng(encodePng(img.w, img.h, img.rgba));
  assert.equal(grid.count, 512);
  assert.deepEqual(grid.cell(300), cellArt(300, 24, 36));
});

test("sheet: sizes that are not a sheet, or are ambiguous, are refused", () => {
  assert.throws(() => sheetGeometry(36, 54 * 100), /not a font sheet/);
  assert.throws(() => sheetGeometry(35, 13824), /not a font sheet/);
  assert.throws(() => decodeSheetPng(encodePng(2, 2, new Uint8Array(16))), /2x2 image is not a font sheet/);
  // 72 x 27648: pages are 256 high, and a taller sheet must be a single column - this is neither
  assert.throws(() => sheetGeometry(72, 27648), /not a font sheet/);
  // an explicit cell size settles it, and a wrong one is refused
  assert.deepEqual(sheetGeometry(36, 13824, [36, 54]), { cw: 36, ch: 54, cols: 1, rows: 256 });
  assert.throws(() => sheetGeometry(36, 13824, [24, 36]), /not a font sheet/);
});

// ---- .mcm ----------------------------------------------------------------------------------------

test("mcm: 256 glyphs, 12x18, white 2 / black 0 / transparent 1 and 3", () => {
  const grid = decodeMcm(mcmFile(256));
  assert.equal(grid.format, "mcm");
  assert.deepEqual([grid.cw, grid.ch, grid.count], [12, 18, 256]);
  const code = 0x41;                              // column x=5, black at (11, 17-11=6)
  assert.deepEqual(px(grid, code, 5, 0), [255, 255, 255, 255]);
  assert.deepEqual(px(grid, code, 5, 17), [255, 255, 255, 255]);
  assert.deepEqual(px(grid, code, 11, 6), [0, 0, 0, 255], "outline pixel stays black and opaque");
  assert.deepEqual(px(grid, code, 4, 0), [0, 0, 0, 0], "level 3 is transparent");
  assert.deepEqual(px(grid, code, 4, 1), [0, 0, 0, 0], "level 1 is transparent");
  assert.ok(transparent(grid.cell(0)));
  assert.equal(grid.has(1), true);
});

test("mcm: 512 glyphs (INAV), CRLF line ends, bytes or string", () => {
  const text = mcmFile(512, "\r\n");
  const grid = decodeMcm(new TextEncoder().encode(text));
  assert.equal(grid.count, 512);
  assert.deepEqual(px(grid, 300, 300 % 12, 9), [255, 255, 255, 255]);
  assert.deepEqual(px(grid, 300, 11, 17 - (300 % 18)), [0, 0, 0, 255]);
});

test("mcm: outline=false drops the black pixels", () => {
  const grid = decodeMcm(mcmFile(256), { outline: false });
  assert.deepEqual(px(grid, 0x41, 11, 6), [0, 0, 0, 0]);
  assert.deepEqual(px(grid, 0x41, 5, 3), [255, 255, 255, 255]);
});

test("mcm: truncated, wrong header and bad lines are refused", () => {
  const lines = mcmFile(256).split("\n");
  assert.throws(() => decodeMcm(lines.slice(0, 1000).join("\n")), /999 data lines.*truncated/);
  assert.throws(() => decodeMcm(lines.slice(0, -2).join("\n")), /16383 data lines/);
  assert.throws(() => decodeMcm(["NOT_A_FONT", ...lines.slice(1)].join("\n")), /expected "MAX7456"/);
  assert.throws(() => decodeMcm(["FBOSD_SMALL", ...lines.slice(1)].join("\n")), /FBOSD_SMALL/);
  const broken = [...lines];
  broken[70] = "0101x101";
  assert.throws(() => decodeMcm(broken.join("\n")), /line 71/);
  assert.throws(() => decodeMcm(""), /expected "MAX7456"/);
});

// ---- INAV glyph folder ---------------------------------------------------------------------------

const glyph = (code: number, cw = 36, ch = 54) => ({ name: `36x54/${String(code).padStart(3, "0")}.png`, bytes: encodePng(cw, ch, cellArt(code, cw, ch)) });

test("glyphs: NNN.png per code, sparse codes transparent, count rounded to 256", () => {
  const grid = decodeGlyphFolder([glyph(0), glyph(1), glyph(0x41), glyph(300), { name: "README.md", bytes: new Uint8Array(3) }]);
  assert.equal(grid.format, "glyphs");
  assert.deepEqual([grid.cw, grid.ch, grid.count], [36, 54, 512]);
  assert.deepEqual(grid.cell(0x41), cellArt(0x41, 36, 54));
  assert.deepEqual(grid.cell(300), cellArt(300, 36, 54));
  assert.equal(grid.has(2), false);
  assert.ok(transparent(grid.cell(2)));
  assert.ok(transparent(grid.cell(0)));
  assert.equal(grid.has(0), false);
});

test("glyphs: multi-code images are skipped by default (as gen_dpf.py) and split with composites", () => {
  // 008-009.png: two cells side by side; 010_014.png: five cells, 3 across, wrapping
  const pair = sheetImage(36, 54, 2, 1);           // cell art for codes 0 and 1 side by side
  const range = new Uint8Array(108 * 108 * 4);
  for (let i = 0; i < 5; i++) {
    const art = cellArt(10 + i, 36, 54), x0 = (i % 3) * 36, y0 = Math.floor(i / 3) * 54;
    for (let y = 0; y < 54; y++) range.set(art.subarray(y * 144, (y + 1) * 144), ((y0 + y) * 108 + x0) * 4);
  }
  const files = [glyph(1), { name: "008-009.png", bytes: encodePng(pair.w, pair.h, pair.rgba) },
                 { name: "010_014.png", bytes: encodePng(108, 108, range) }, { name: "font.png", bytes: new Uint8Array(1) }];
  const plain = decodeGlyphFolder(files);
  assert.equal(plain.has(8), false);
  assert.equal(plain.has(12), false);
  assert.deepEqual(plain.skipped.sort(), ["008-009.png: multi-code image (composites off)", "010_014.png: multi-code image (composites off)", "font.png: not a glyph name"]);
  const all = decodeGlyphFolder(files, { composites: true });
  assert.deepEqual(all.cell(8), cellArt(0, 36, 54), "first listed code takes the first cell");
  assert.deepEqual(all.cell(9), cellArt(1, 36, 54));
  for (let i = 0; i < 5; i++) assert.deepEqual(all.cell(10 + i), cellArt(10 + i, 36, 54), `code ${10 + i}`);
});

test("glyphs: mixed sizes, empty folders and bad PNGs are refused", () => {
  assert.throws(() => decodeGlyphFolder([glyph(1), glyph(2, 24, 36)]), /different sizes/);
  assert.throws(() => decodeGlyphFolder([]), /no NNN\.png/);
  assert.throws(() => decodeGlyphFolder([{ name: "005.png", bytes: Uint8Array.of(1, 2) }]), /005\.png: png: not a PNG/);
  const small = { name: "008-009.png", bytes: encodePng(36, 54, new Uint8Array(36 * 54 * 4)) };
  assert.throws(() => decodeGlyphFolder([glyph(1), small], { composites: true }), /does not hold 2 cells/);
});
