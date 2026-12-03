// Turn a Betaflight font picture into a .tgf sheet for the osdfont mod (format: ../tgf.h).
// Pure: no DOM and no Node APIs, so the web app and the CLI (../tools/png2tgf.ts) share it.
//
// Input: a column PNG as msp-osd and Walksnail ship them (RGBA, straight alpha): 256 glyphs
// stacked top to bottom, 36x54 or 24x36 each; a wider picture holds more columns side by side
// (pages, colour variants), and only the first one is used. Output: the 16x10 sheet of the
// slot, glyph of code n (0x00..0x9F) at column n & 15, row n >> 4, BGRA, premultiplied.
//
// SPDX-License-Identifier: AGPL-3.0-or-later

export type Target = "hd" | "auto";

/** Like ImageData: rows top first, 4 bytes per pixel R, G, B, A, straight alpha. */
export interface Rgba {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

export const TGF_HEADER = 16;
export const TGF_COLS = 16;
export const TGF_ROWS = 10;
export const TGF_FLAG_PREMULTIPLIED = 1;
/** Codes on the sheet: 0x00..0x9F. */
export const TGF_GLYPHS = TGF_COLS * TGF_ROWS;
/** Glyphs in one column of a source picture. */
export const SOURCE_GLYPHS = 256;

export const TARGETS: Record<Target, { w: number; h: number; cell: { w: number; h: number } }> = {
  hd: { w: 576, h: 540, cell: { w: 36, h: 54 } },
  auto: { w: 704, h: 660, cell: { w: 44, h: 66 } },
};

/** The glyph sizes a source column may have. */
export const SOURCE_GLYPH_SIZES = [
  { w: 36, h: 54 },
  { w: 24, h: 36 },
] as const;

export const tgfFileSize = (t: Target) => TGF_HEADER + TARGETS[t].w * TARGETS[t].h * 4;

export interface Layout {
  glyph: { w: number; h: number };
  /** Glyph columns side by side in the picture; column 0 is used. */
  columns: number;
}

/** Which source layout a picture has, from its size; throws with the reason otherwise. */
export function detectLayout(width: number, height: number): Layout {
  for (const g of SOURCE_GLYPH_SIZES) {
    if (height !== g.h * SOURCE_GLYPHS) continue;
    if (width < g.w || width % g.w)
      throw new Error(`${width}x${height}: the height fits ${g.w}x${g.h} glyphs, but the width is not a multiple of ${g.w}`);
    return { glyph: { w: g.w, h: g.h }, columns: width / g.w };
  }
  const known = SOURCE_GLYPH_SIZES.map((g) => `${g.w}x${g.h} (a column ${g.w}x${g.h * SOURCE_GLYPHS})`).join(" or ");
  throw new Error(`${width}x${height} is not a font column picture: expected 256 glyphs of ${known} stacked vertically`);
}

/** One glyph of the source, premultiplied, as floats (4 per pixel, R, G, B, A in 0..255). */
function sourceGlyph(img: Rgba, g: { w: number; h: number }, code: number): Float64Array {
  const out = new Float64Array(g.w * g.h * 4);
  const y0 = code * g.h;
  for (let y = 0; y < g.h; y++) {
    let s = ((y0 + y) * img.width) * 4;
    let d = y * g.w * 4;
    for (let x = 0; x < g.w; x++, s += 4, d += 4) {
      const a = img.data[s + 3];
      out[d] = (img.data[s] * a) / 255;
      out[d + 1] = (img.data[s + 1] * a) / 255;
      out[d + 2] = (img.data[s + 2] * a) / 255;
      out[d + 3] = a;
    }
  }
  return out;
}

/** For each destination pixel along one axis: the source pixels it covers and their weights (area). */
function areaWeights(src: number, dst: number): { i: number; w: number }[][] {
  const scale = src / dst;
  const res: { i: number; w: number }[][] = [];
  for (let d = 0; d < dst; d++) {
    const a = d * scale, b = (d + 1) * scale;
    const taps: { i: number; w: number }[] = [];
    for (let i = Math.floor(a); i < Math.min(Math.ceil(b), src); i++) {
      const w = Math.min(b, i + 1) - Math.max(a, i);
      if (w > 1e-12) taps.push({ i, w: w / scale });
    }
    res.push(taps);
  }
  return res;
}

/**
 * Resample a premultiplied glyph by area averaging (each destination pixel is the coverage-weighted
 * mean of the source pixels under it), separably. Works both ways; it stays inside the glyph, so
 * neighbouring glyphs never bleed into a cell, and premultiplied input means no dark fringes.
 */
function resample(src: Float64Array, sw: number, sh: number, dw: number, dh: number): Float64Array {
  const wx = areaWeights(sw, dw), wy = areaWeights(sh, dh);
  const mid = new Float64Array(dw * sh * 4);
  for (let y = 0; y < sh; y++)
    for (let x = 0; x < dw; x++)
      for (const { i, w } of wx[x])
        for (let c = 0; c < 4; c++) mid[(y * dw + x) * 4 + c] += src[(y * sw + i) * 4 + c] * w;
  const out = new Float64Array(dw * dh * 4);
  for (let y = 0; y < dh; y++)
    for (const { i, w } of wy[y])
      for (let x = 0; x < dw; x++)
        for (let c = 0; c < 4; c++) out[(y * dw + x) * 4 + c] += mid[(i * dw + x) * 4 + c] * w;
  return out;
}

const clamp255 = (v: number) => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));

/** Write the 16-byte header of a sheet for `t`, flags as given. */
export function tgfHeader(t: Target, flags = TGF_FLAG_PREMULTIPLIED): Uint8Array {
  const h = new Uint8Array(TGF_HEADER);
  const v = new DataView(h.buffer);
  h.set([0x54, 0x47, 0x46, 0x31]); // "TGF1"
  v.setUint16(4, TARGETS[t].w, true);
  v.setUint16(6, TARGETS[t].h, true);
  v.setUint16(8, TGF_COLS, true);
  v.setUint16(10, TGF_ROWS, true);
  v.setUint32(12, flags, true);
  return h;
}

/**
 * Convert a font column picture to a .tgf for `target`. Glyphs 0x00..0x9F of the first column go
 * to the sheet; 0x00 is the empty OSD cell and always comes out fully transparent.
 */
export function convertFont(img: Rgba, target: Target): Uint8Array {
  if (img.data.length !== img.width * img.height * 4)
    throw new Error(`pixel data is ${img.data.length} bytes, expected ${img.width * img.height * 4} for ${img.width}x${img.height} RGBA`);
  const { glyph: g } = detectLayout(img.width, img.height);
  const t = TARGETS[target];
  const cw = t.cell.w, ch = t.cell.h;
  const file = new Uint8Array(tgfFileSize(target));
  file.set(tgfHeader(target), 0);
  const px = file.subarray(TGF_HEADER);
  const identity = g.w === cw && g.h === ch;

  for (let code = 1; code < TGF_GLYPHS; code++) {
    const ox = (code & 15) * cw, oy = (code >> 4) * ch;
    if (identity) {
      // 1:1, in integers, exactly as tgf.h premultiplies: (c*a + 127) / 255
      const y0 = code * g.h;
      for (let y = 0; y < ch; y++) {
        let s = (y0 + y) * img.width * 4;
        let d = ((oy + y) * t.w + ox) * 4;
        for (let x = 0; x < cw; x++, s += 4, d += 4) {
          const a = img.data[s + 3];
          px[d] = Math.floor((img.data[s + 2] * a + 127) / 255); // B
          px[d + 1] = Math.floor((img.data[s + 1] * a + 127) / 255); // G
          px[d + 2] = Math.floor((img.data[s] * a + 127) / 255); // R
          px[d + 3] = a;
        }
      }
      continue;
    }
    const scaled = resample(sourceGlyph(img, g, code), g.w, g.h, cw, ch);
    for (let y = 0; y < ch; y++) {
      let s = y * cw * 4;
      let d = ((oy + y) * t.w + ox) * 4;
      for (let x = 0; x < cw; x++, s += 4, d += 4) {
        const a = clamp255(scaled[s + 3]);
        px[d] = Math.min(clamp255(scaled[s + 2]), a);
        px[d + 1] = Math.min(clamp255(scaled[s + 1]), a);
        px[d + 2] = Math.min(clamp255(scaled[s]), a);
        px[d + 3] = a;
      }
    }
  }
  // code 0 (cell 0,0) stays all zero: the file starts zeroed and the loop skips it
  return file;
}

/** The checks of tgf.h's tgf_check, same order and codes. */
export const TGF_OK = 0, TGF_E_SHORT = 1, TGF_E_MAGIC = 2, TGF_E_SIZE = 3, TGF_E_GRID = 4, TGF_E_FLAGS = 5, TGF_E_LENGTH = 6;

export function checkTgf(file: Uint8Array, target: Target): { code: number; flags?: number } {
  if (file.length < TGF_HEADER) return { code: TGF_E_SHORT };
  const v = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (file[0] !== 0x54 || file[1] !== 0x47 || file[2] !== 0x46 || file[3] !== 0x31) return { code: TGF_E_MAGIC };
  const t = TARGETS[target];
  if (v.getUint16(4, true) !== t.w || v.getUint16(6, true) !== t.h) return { code: TGF_E_SIZE };
  if (v.getUint16(8, true) !== TGF_COLS || v.getUint16(10, true) !== TGF_ROWS) return { code: TGF_E_GRID };
  const flags = v.getUint32(12, true);
  if (flags & ~TGF_FLAG_PREMULTIPLIED) return { code: TGF_E_FLAGS };
  if (file.length !== tgfFileSize(target)) return { code: TGF_E_LENGTH, flags };
  return { code: TGF_OK, flags };
}

/** Problems with a premultiplied sheet's pixels: a colour above alpha, or a non-empty cell 0x00. */
export function checkPixels(file: Uint8Array, target: Target): string[] {
  const t = TARGETS[target];
  const px = file.subarray(TGF_HEADER);
  const errs: string[] = [];
  for (let i = 0; i < px.length; i += 4)
    if (px[i] > px[i + 3] || px[i + 1] > px[i + 3] || px[i + 2] > px[i + 3]) {
      errs.push(`pixel ${(i / 4) % t.w},${Math.floor(i / 4 / t.w)}: colour above alpha`);
      break;
    }
  for (let y = 0; y < t.cell.h; y++)
    for (let x = 0; x < t.cell.w * 4; x++)
      if (px[y * t.w * 4 + x]) return [...errs, "cell 0x00 is not fully transparent"];
  return errs;
}

/** A sheet as straight RGBA composited over an opaque grey `bg` (premultiplied: src + bg*(255 - a)/255), for previews. */
export function previewOver(file: Uint8Array, target: Target, bg = 0x30): Rgba {
  const t = TARGETS[target];
  const px = file.subarray(TGF_HEADER);
  const data = new Uint8Array(t.w * t.h * 4);
  for (let i = 0; i < data.length; i += 4) {
    const k = (bg * (255 - px[i + 3])) / 255;
    data[i] = clamp255(px[i + 2] + k);
    data[i + 1] = clamp255(px[i + 1] + k);
    data[i + 2] = clamp255(px[i] + k);
    data[i + 3] = 255;
  }
  return { width: t.w, height: t.h, data };
}
