// The overlay's atlases, built on the host from any glyph source: the bundle's presets at build
// time, an upload in the app. The goggles serve the result as it is (osd_fonts.c), so everything
// about the look is decided here: which source fills which code, scaling to the goggles' cells,
// colour. No DOM here: the bundle build, the CLI and the app share it.
import { buildDpf, type Sheet } from "./dpf.ts";
import type { CellGrid } from "./fontsheet.ts";

export type Fc = "bf" | "inav";
export type Shape = { name: string; cw: number; ch: number; rows: number };

/** DJI's four atlases, two per flight controller: the 53x20 HD canvas and the 30x16 one ("Auto").
 *  16 columns, code = row * 16 + col: BF's sheets hold codes 0x00-0x9F, INAV's 0x000-0x1FF. */
export const ATLASES: Record<Fc, readonly [Shape, Shape]> = {
  bf: [
    { name: "MxDisplayPortBFHDFont", cw: 36, ch: 54, rows: 10 },
    { name: "MxDisplayPortBFAutoFont", cw: 44, ch: 66, rows: 10 },
  ],
  inav: [
    { name: "MxDisplayPortINAVHDFont", cw: 36, ch: 54, rows: 32 },
    { name: "MxDisplayPortINAVAutoFont", cw: 44, ch: 66, rows: 32 },
  ],
};

/** The ASCII slots: uppercase only, 0x60 and up are symbols in both code maps. */
export const TEXT_LO = 0x20;
export const TEXT_HI = 0x5f;
/** ASCII slots that hold symbols in INAV's code map (INAV's io/osd symbols), never text. */
export const INAV_SYMBOL_SLOTS: ReadonlySet<number> = new Set([0x22, 0x24, 0x27]);
/** The row text rests on, measured on DJI's sheets, by cell height. */
const BASELINE: Record<number, number> = { 54: 42, 66: 51 };

/** Where an atlas cell's pixels come from. */
export type Glyphs = {
  /** the code's art in a cw x ch cell, straight-alpha RGBA, or null when the source has none */
  cell(code: number, cw: number, ch: number): Uint8Array | null;
  /** whether the source follows INAV's code map (0x22/0x24/0x27 are symbols) */
  inav: boolean;
};

/** A decoded source (fontsheet.ts) as glyphs at any of the goggles' cell sizes. A source at the
 *  cell's size is copied 1:1. MAX7456 art (12x18, two levels) is scaled by the largest integer
 *  factor that fits, centred, on the baseline - 3x on both canvases. Antialiased art (36x54,
 *  24x36) is resampled to the whole cell, as the art fills its cell at every size. */
export function gridGlyphs(grid: CellGrid, inav: boolean): Glyphs {
  const pixelArt = grid.cw === 12 && grid.ch === 18;
  return {
    inav,
    cell(code, cw, ch) {
      if (code >= grid.count || !grid.has(code)) return null;
      const src = grid.cell(code);
      if (grid.cw === cw && grid.ch === ch) return src;
      if (!pixelArt) return resample(src, grid.cw, grid.ch, cw, ch);
      const k = Math.max(1, Math.min(Math.floor(cw / grid.cw), Math.floor(ch / grid.ch)));
      const w = grid.cw * k, h = grid.ch * k;
      // the art's own baseline is its row 12 (MAX7456 fonts' letters end there)
      const x0 = (cw - w) >> 1;
      const y0 = Math.min(Math.max(0, (BASELINE[ch] ?? ch) - 13 * k), ch - h);
      const out = new Uint8Array(cw * ch * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const s = (Math.floor(y / k) * grid.cw + Math.floor(x / k)) * 4;
          out.set(src.subarray(s, s + 4), ((y0 + y) * cw + x0 + x) * 4);
        }
      }
      return out;
    },
  };
}

/** Cells that already have the goggles' sizes: sheets of 16 columns whose first cell is code
 *  `first` (the ASCII cells of a rasterised font: first = 0x20, four rows), or whole atlases read
 *  back from a .dpf (first = 0). A size the sheets lack has no art. */
export function sheetGlyphs(sheets: readonly Sheet[], inav: boolean, first = 0): Glyphs {
  return {
    inav,
    cell(code, cw, ch) {
      const s = sheets.find((x) => x.cw === cw && x.ch === ch);
      const i = code - first;
      if (!s || i < 0 || i >= s.cols * s.rows) return null;
      const out = new Uint8Array(cw * ch * 4);
      const x0 = (i % s.cols) * cw, y0 = Math.floor(i / s.cols) * ch;
      for (let y = 0; y < ch; y++) {
        const o = ((y0 + y) * s.w + x0) * 4;
        out.set(s.rgba.subarray(o, o + cw * 4), y * cw * 4);
      }
      return out;
    },
  };
}

/** Whether `code` of an `fc` atlas is taken from the text source: an ASCII slot that is text in
 *  the atlas's code map and in the text source's. */
export function isText(fc: Fc, code: number, text: Glyphs): boolean {
  if (code < TEXT_LO || code > TEXT_HI) return false;
  return !((fc === "inav" || text.inav) && INAV_SYMBOL_SLOTS.has(code));
}

/** One atlas: every code from `symbols`, the text slots from `text` when given. Code 0 is the
 *  blank cell the overlay fills the screen with, so it stays transparent whatever a source has
 *  there; colour channels are zeroed where alpha is (they are invisible, and compress better). */
export function buildAtlas(fc: Fc, shape: Shape, symbols: Glyphs, text?: Glyphs): Sheet {
  const { name, cw, ch, rows } = shape;
  const w = cw * 16, h = ch * rows;
  const rgba = new Uint8Array(w * h * 4);
  for (let code = 1; code < 16 * rows; code++) {
    const src = text && isText(fc, code, text) ? text : symbols;
    const cell = src.cell(code, cw, ch);
    if (!cell) continue;
    const x0 = (code % 16) * cw, y0 = Math.floor(code / 16) * ch;
    for (let y = 0; y < ch; y++) rgba.set(cell.subarray(y * cw * 4, (y + 1) * cw * 4), ((y0 + y) * w + x0) * 4);
  }
  for (let i = 0; i < rgba.length; i += 4) if (!rgba[i + 3]) rgba[i] = rgba[i + 1] = rgba[i + 2] = 0;
  return { name, cw, ch, cols: 16, rows, w, h, rgba };
}

/** The file for one flight controller: its two atlases, ready for the goggles. */
export function buildFcFile(fc: Fc, symbols: Glyphs, text?: Glyphs): Uint8Array {
  return buildDpf(ATLASES[fc].map((shape) => buildAtlas(fc, shape, symbols, text)));
}

// ---- resampling --------------------------------------------------------------------------------

/** Bicubic (a = -0.5), separable, in premultiplied space so a transparent neighbour's colour does
 *  not bleed into the edge. Downscaling widens the kernel, as image libraries do. */
export function resample(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array {
  const pre = new Float64Array(sw * sh * 4);
  for (let i = 0; i < sw * sh * 4; i += 4) {
    const a = src[i + 3] / 255;
    pre[i] = src[i] * a; pre[i + 1] = src[i + 1] * a; pre[i + 2] = src[i + 2] * a; pre[i + 3] = src[i + 3];
  }
  const horiz = pass(pre, sw, sh, dw, true);
  const both = pass(horiz, dw, sh, dh, false);
  const out = new Uint8Array(dw * dh * 4);
  for (let i = 0; i < out.length; i += 4) {
    const a = Math.min(255, Math.max(0, Math.round(both[i + 3])));
    out[i + 3] = a;
    if (!a) continue;
    const k = 255 / Math.max(both[i + 3], 1e-9);
    for (let c = 0; c < 3; c++) out[i + c] = Math.min(255, Math.max(0, Math.round(both[i + c] * k)));
  }
  return out;
}

function cubic(x: number): number {
  const a = -0.5, t = Math.abs(x);
  if (t < 1) return ((a + 2) * t - (a + 3)) * t * t + 1;
  if (t < 2) return (((t - 5) * t + 8) * t - 4) * a;
  return 0;
}

/** One axis of the resize: `n` source samples become `m`, along x (horizontal) or y. */
function pass(src: Float64Array, w: number, h: number, m: number, horizontal: boolean): Float64Array {
  const n = horizontal ? w : h;
  const ow = horizontal ? m : w, oh = horizontal ? h : m;
  const out = new Float64Array(ow * oh * 4);
  const scale = n / m, support = 2 * Math.max(1, scale), stretch = Math.max(1, scale);
  for (let j = 0; j < m; j++) {
    const centre = (j + 0.5) * scale;
    const lo = Math.max(0, Math.floor(centre - support)), hi = Math.min(n, Math.ceil(centre + support));
    const wts: number[] = [];
    let sum = 0;
    for (let i = lo; i < hi; i++) { const v = cubic((i + 0.5 - centre) / stretch); wts.push(v); sum += v; }
    for (let k = 0; k < wts.length; k++) wts[k] /= sum;
    const lines = horizontal ? h : w;
    for (let l = 0; l < lines; l++) {
      const o = (horizontal ? l * ow + j : j * ow + l) * 4;
      for (let k = 0; k < wts.length; k++) {
        const i = lo + k;
        const s = (horizontal ? l * w + i : i * w + l) * 4;
        out[o] += src[s] * wts[k]; out[o + 1] += src[s + 1] * wts[k];
        out[o + 2] += src[s + 2] * wts[k]; out[o + 3] += src[s + 3] * wts[k];
      }
    }
  }
  return out;
}
