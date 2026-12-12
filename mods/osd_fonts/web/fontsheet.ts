// Source decoders for OSD font sheets: each community format becomes one normalised cell grid,
// code -> cell of straight-alpha RGBA at the source's own cell size, colour as drawn (never forced
// to white). The atlas builder takes it from there (layout, scaling to the goggles' cells, encoding).
//
// Formats (v1):
//   - sheet PNG (msp-osd / WTFOS, Walksnail Avatar, INAV/hdosd-font-tool output): pages of 256
//     glyphs in one column each, pages side by side (font_btfl.png: 4 x 256 at 36x54) or, as some
//     Walksnail sets do, one column of 512 (INAV7_*_24.png: 24x18432). Cells 36x54, 24x36, 12x18.
//     Naming is not a size hint: msp-osd's font_<fc>.png is 36x54 and font_<fc>_hd.png is 24x36.
//   - MAX7456 .mcm (Betaflight 256 glyphs, INAV 512): 12x18, two bits per pixel.
//   - INAV configurator glyph folder (resources/osd/digital/default/36x54): one PNG per code.
//
// No DOM here: the CLI and the app share it.
import { decodePng } from "#core/png.ts";

export type CellGrid = {
  /** which decoder produced it */
  format: "sheet" | "mcm" | "glyphs";
  /** cell size in pixels, the source's own (not scaled) */
  cw: number;
  ch: number;
  /** codes 0 .. count-1 exist in the grid (a multiple of 256) */
  count: number;
  /** whether the source defines art for `code`; false for code 0 and for codes a folder lacks */
  has(code: number): boolean;
  /** a copy of the cell: cw*ch*4 bytes, straight-alpha RGBA. Code 0 and missing codes are fully
   *  transparent; codes outside 0..count-1 throw. */
  cell(code: number): Uint8Array;
  /** files the decoder ignored, with the reason (glyph folders only) */
  skipped: string[];
};

/** Cell sizes a sheet may use, largest first. */
export const SHEET_CELLS: readonly (readonly [number, number])[] = [[36, 54], [24, 36], [12, 18]];

function makeGrid(format: CellGrid["format"], cw: number, ch: number, count: number, px: Uint8Array,
                  defined: Uint8Array, skipped: string[] = []): CellGrid {
  const size = cw * ch * 4;
  px.fill(0, 0, size);            // code 0 is the blank cell, whatever the source drew there
  defined[0] = 0;
  const check = (code: number) => {
    if (!Number.isInteger(code) || code < 0 || code >= count) throw new RangeError(`code ${code} outside 0..${count - 1}`);
  };
  return {
    format, cw, ch, count, skipped,
    has: (code) => { check(code); return defined[code] === 1; },
    cell: (code) => { check(code); return px.slice(code * size, (code + 1) * size); },
  };
}

// ---- sheet PNG ---------------------------------------------------------------------------------

type Image = { w: number; h: number; rgba: Uint8Array };

/** Which cell size and layout an image of w x h is, or why it is none. Pages are 256 rows high
 *  (side by side), or the image is a single column whose height is a multiple of 256 cells. */
export function sheetGeometry(w: number, h: number, cell?: readonly [number, number]): { cw: number; ch: number; cols: number; rows: number } {
  const fits: { cw: number; ch: number; cols: number; rows: number }[] = [];
  for (const [cw, ch] of cell ? [cell] : SHEET_CELLS) {
    if (h === 256 * ch && w % cw === 0 && w > 0) fits.push({ cw, ch, cols: w / cw, rows: 256 });
    else if (w === cw && h % (256 * ch) === 0 && h > 0) fits.push({ cw, ch, cols: 1, rows: h / ch });
  }
  if (fits.length === 1) return fits[0];
  const sizes = (cell ? [cell] : SHEET_CELLS).map(([a, b]) => `${a}x${b}`).join(", ");
  if (!fits.length) {
    throw new Error(`a ${w}x${h} image is not a font sheet: expected columns of 256 glyphs ` +
                    `(height 256 x cell height, width a multiple of the cell width) with cells of ${sizes}`);
  }
  throw new Error(`a ${w}x${h} image fits more than one cell size (${fits.map((f) => `${f.cw}x${f.ch}`).join(", ")}); give the cell size`);
}

/** Decode an already-decoded sheet image (see decodeSheetPng). */
export function decodeSheetImage(img: Image, cell?: readonly [number, number]): CellGrid {
  const { cw, ch, cols, rows } = sheetGeometry(img.w, img.h, cell);
  if (img.rgba.length !== img.w * img.h * 4) throw new Error(`sheet: ${img.rgba.length} bytes for ${img.w}x${img.h} RGBA`);
  const count = cols * rows;
  const size = cw * ch * 4;
  const px = new Uint8Array(count * size);
  const defined = new Uint8Array(count).fill(1);
  for (let col = 0; col < cols; col++) {
    for (let row = 0; row < rows; row++) {
      const code = col * rows + row;              // page-major: each column is the next page
      for (let y = 0; y < ch; y++) {
        const src = ((row * ch + y) * img.w + col * cw) * 4;
        px.set(img.rgba.subarray(src, src + cw * 4), code * size + y * cw * 4);
      }
    }
  }
  return makeGrid("sheet", cw, ch, count, px, defined);
}

/** msp-osd / WTFOS / Walksnail sheet PNG -> cell grid. `cell` forces a cell size when the image
 *  size alone is ambiguous. */
export function decodeSheetPng(png: Uint8Array, cell?: readonly [number, number]): CellGrid {
  return decodeSheetImage(decodePng(png), cell);
}

// ---- MAX7456 .mcm ------------------------------------------------------------------------------

export const MCM_CW = 12;
export const MCM_CH = 18;
const MCM_LINES = 64;                // lines (bytes) per glyph in the file
const MCM_BYTES = 54;                // of which carry pixels: 18 rows x 3 bytes x 4 pixels

/** MAX7456 .mcm -> 12x18 cell grid (256 glyphs for Betaflight, 512 for INAV).
 *
 * The file is text: a "MAX7456" line, then 64 lines of eight '0'/'1' per glyph, each line one byte
 * = four 2-bit pixels, leftmost pixel in the top bits; the first 54 bytes are the glyph's 18 rows.
 * Pixel values (MAX7456 datasheet; betaflight-configurator src/js/utils/osdFont.ts): 0 black,
 * 2 white, 1 and 3 transparent. Black is the outline and stays opaque black unless `outline` is
 * false, which drops it (the white-only look of today's packs). */
export function decodeMcm(file: string | Uint8Array, opts: { outline?: boolean } = {}): CellGrid {
  const outline = opts.outline ?? true;
  const text = typeof file === "string" ? file : new TextDecoder("latin1").decode(file);
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const header = lines.shift() ?? "";
  if (header !== "MAX7456") {
    throw new Error(header === "FBOSD_SMALL"
      ? ".mcm: FBOSD_SMALL (framebuffer small font) is not supported, only MAX7456"
      : `.mcm: first line is "${header.slice(0, 20)}", expected "MAX7456"`);
  }
  const glyphs = lines.length / MCM_LINES;
  if (glyphs !== 256 && glyphs !== 512) {
    throw new Error(`.mcm: ${lines.length} data lines; a font has ${256 * MCM_LINES} (256 glyphs) or ` +
                    `${512 * MCM_LINES} (512 glyphs)${lines.length < 512 * MCM_LINES ? " - truncated?" : ""}`);
  }
  const bad = lines.findIndex((l) => !/^[01]{8}$/.test(l));
  if (bad >= 0) throw new Error(`.mcm: line ${bad + 2} is "${lines[bad].slice(0, 20)}", expected eight 0/1 digits`);

  const size = MCM_CW * MCM_CH * 4;
  const px = new Uint8Array(glyphs * size);
  for (let code = 0; code < glyphs; code++) {
    for (let b = 0; b < MCM_BYTES; b++) {
      const v = parseInt(lines[code * MCM_LINES + b], 2);
      for (let k = 0; k < 4; k++) {
        const level = (v >> (6 - 2 * k)) & 3;
        const o = code * size + (b * 4 + k) * 4;   // 3 bytes = 12 pixels per row, so byte*4 is the pixel index
        if (level === 2) px.set([255, 255, 255, 255], o);
        else if (level === 0 && outline) px.set([0, 0, 0, 255], o);
      }
    }
  }
  return makeGrid("mcm", MCM_CW, MCM_CH, glyphs, px, new Uint8Array(glyphs).fill(1));
}

// ---- INAV glyph folder -------------------------------------------------------------------------

export type GlyphFile = { name: string; bytes: Uint8Array };

/** INAV configurator glyph folder (one size directory, e.g. resources/osd/digital/default/36x54)
 *  -> cell grid. Pass the directory's files; names may carry a path.
 *
 * `NNN.png` is the glyph for code NNN, read the way gen_dpf.py reads the set. The folder also has
 * multi-code images, laid out as hdosd-font-tool reads them: `008-009.png` lists codes (cells left
 * to right, wrapping at the image width) and `257_296.png` is an inclusive range. gen_dpf.py skips
 * these, so they are skipped unless `composites` is true. The cell size is that of the NNN.png
 * files, which must all agree; codes no file defines are transparent and has() is false. */
export function decodeGlyphFolder(files: Iterable<GlyphFile>, opts: { composites?: boolean } = {}): CellGrid {
  const singles = new Map<number, Image>();
  const multis: { name: string; codes: number[]; img: Image }[] = [];
  const skipped: string[] = [];
  for (const f of files) {
    const name = f.name.split(/[\\/]/).pop()!;
    if (!/\.png$/i.test(name)) continue;
    const stem = name.slice(0, -4);
    let codes: number[] | null = null;
    if (/^\d+$/.test(stem)) codes = [Number(stem)];
    else if (/^\d+(-\d+)+$/.test(stem)) codes = stem.split("-").map(Number);
    else if (/^\d+_\d+$/.test(stem)) {
      const [a, b] = stem.split("_").map(Number);
      if (b < a) throw new Error(`${name}: range ends before it starts`);
      codes = Array.from({ length: b - a + 1 }, (_, i) => a + i);
    }
    if (!codes) { skipped.push(`${name}: not a glyph name`); continue; }
    if (codes.some((c) => c > 4095)) throw new Error(`${name}: code above 4095`);
    if (codes.length > 1 && !opts.composites) { skipped.push(`${name}: multi-code image (composites off)`); continue; }
    let img: Image;
    try { img = decodePng(f.bytes); } catch (e) { throw new Error(`${name}: ${(e as Error).message}`); }
    if (codes.length === 1) singles.set(codes[0], img);
    else multis.push({ name, codes, img });
  }
  if (!singles.size) throw new Error("glyph folder: no NNN.png glyphs");

  const sizes = new Map<string, number>();
  for (const img of singles.values()) sizes.set(`${img.w}x${img.h}`, (sizes.get(`${img.w}x${img.h}`) ?? 0) + 1);
  if (sizes.size > 1) {
    throw new Error(`glyph folder: glyphs have different sizes (${[...sizes].map(([s, n]) => `${n} x ${s}`).join(", ")}); ` +
                    "pass one size directory (12x18, 24x36 or 36x54)");
  }
  const first = singles.values().next().value!;
  const cw = first.w, ch = first.h;

  let max = Math.max(...singles.keys());
  for (const m of multis) max = Math.max(max, ...m.codes);
  const count = Math.ceil((max + 1) / 256) * 256;
  const size = cw * ch * 4;
  const px = new Uint8Array(count * size);
  const defined = new Uint8Array(count);
  const put = (code: number, img: Image, x0: number, y0: number) => {
    for (let y = 0; y < ch; y++) {
      const src = ((y0 + y) * img.w + x0) * 4;
      px.set(img.rgba.subarray(src, src + cw * 4), code * size + y * cw * 4);
    }
    defined[code] = 1;
  };
  for (const m of multis) {
    const across = m.img.w / cw, down = m.img.h / ch;
    if (!Number.isInteger(across) || !Number.isInteger(down) || across * down < m.codes.length) {
      throw new Error(`${m.name}: ${m.img.w}x${m.img.h} does not hold ${m.codes.length} cells of ${cw}x${ch}`);
    }
    m.codes.forEach((code, i) => put(code, m.img, (i % across) * cw, Math.floor(i / across) * ch));
  }
  for (const [code, img] of singles) put(code, img, 0, 0);   // a single file wins over a composite
  return makeGrid("glyphs", cw, ch, count, px, defined, skipped);
}
