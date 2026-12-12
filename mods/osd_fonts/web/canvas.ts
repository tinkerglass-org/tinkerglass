// The parts of the overlay's converter that need a browser: rasterising a font file (the goggles
// and Node cannot) and drawing a preview.
import { sheetGlyphs, TEXT_HI, TEXT_LO, type Glyphs } from "./atlas.ts";
import type { Sheet } from "./dpf.ts";

/** The two cell sizes, with the baseline and cap height of DJI's text in them (measured on
 *  DJI's sheets). */
export const SHEETS = [
  { cw: 36, ch: 54, baseline: 42, cap: 32 },
  { cw: 44, ch: 66, baseline: 51, cap: 39 },
] as const;

/** One size's ASCII cells (0x20-0x5F, 16 x 4): white ink, coverage in alpha. */
function sheetPixels(sheet: typeof SHEETS[number], draw: (ctx: CanvasRenderingContext2D) => void): Sheet {
  const w = sheet.cw * 16, h = sheet.ch * 4;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#fff";
  draw(ctx);
  const rgba = new Uint8Array(ctx.getImageData(0, 0, w, h).data);
  for (let j = 0; j < rgba.length; j += 4) rgba[j] = rgba[j + 1] = rgba[j + 2] = 255;
  return { name: `${sheet.cw}x${sheet.ch}`, cw: sheet.cw, ch: sheet.ch, cols: 16, rows: 4, w, h, rgba };
}

/** One size per sheet: DJI's cap height, shrunk until the widest glyph fits its cell. */
function sizeFor(ctx: CanvasRenderingContext2D, family: string, cw: number, cap: number): number {
  for (let px = Math.round(cap / 0.7); px > 8; px--) {
    ctx.font = `${px}px "${family}"`;
    let widest = 0;
    for (let code = 0x21; code <= 0x5f; code++) widest = Math.max(widest, ctx.measureText(String.fromCharCode(code)).width);
    if (widest <= cw - 6) return px;
  }
  return 8;
}

/** The ASCII cells of `family` at both cell sizes, as the text of an atlas (web/atlas.ts). */
export function ttfGlyphs(family: string): Glyphs {
  return sheetGlyphs(SHEETS.map((sheet) => sheetPixels(sheet, (ctx) => {
    const px = sizeFor(ctx, family, sheet.cw, sheet.cap);
    ctx.font = `${px}px "${family}"`;
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    for (let code = TEXT_LO; code <= TEXT_HI; code++) {
      const ch = String.fromCharCode(code);
      const w = ctx.measureText(ch).width;
      const r = Math.floor((code - TEXT_LO) / 16), c = (code - TEXT_LO) % 16;
      ctx.fillText(ch, c * sheet.cw + Math.max(0, (sheet.cw - w) / 2), r * sheet.ch + sheet.baseline);
    }
  })), false, TEXT_LO);
}

/** Load a font file into the document so canvas text can use it (both converters draw with it).
 *  Returns the family name. */
export async function loadFontFace(file: File): Promise<string> {
  const family = `osd_fonts-${Date.now().toString(36)}`;
  const face = new FontFace(family, await file.arrayBuffer());
  await face.load();
  document.fonts.add(face);
  return family;
}

/** Draw a line of codes from an atlas, 2x, over the dark grey the preview sits on. */
export function drawRow(canvas: HTMLCanvasElement, sheet: Sheet, codes: number[], scale = 2): void {
  const w = sheet.cw * codes.length;
  const flat = document.createElement("canvas");
  flat.width = w;
  flat.height = sheet.ch;
  const fctx = flat.getContext("2d")!;
  const img = fctx.createImageData(w, sheet.ch);
  codes.forEach((code, i) => {
    const r = Math.floor(code / 16), c = code % 16;
    if (r >= sheet.rows) return;
    for (let y = 0; y < sheet.ch; y++) {
      const src = ((r * sheet.ch + y) * sheet.w + c * sheet.cw) * 4;
      img.data.set(sheet.rgba.subarray(src, src + sheet.cw * 4), (y * w + i * sheet.cw) * 4);
    }
  });
  fctx.putImageData(img, 0, 0);
  canvas.width = w * scale;
  canvas.height = sheet.ch * scale;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#101216";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(flat, 0, 0, canvas.width, canvas.height);
}
