// The parts of the overlay's converter that need a browser: rasterising a font file (the goggles
// and Node cannot) and drawing a preview.
import { buildDpf, type Sheet } from "./dpf.ts";

export const TEXT_LO = 0x20;
export const TEXT_HI = 0x5f;

/** The two sheets a text layer needs: name, cell size, baseline row (measured on DJI's sheets). */
export const SHEETS = [
  { name: "MxDisplayPortBFHDFont", cw: 36, ch: 54, baseline: 42, cap: 32 },
  { name: "MxDisplayPortBFAutoFont", cw: 44, ch: 66, baseline: 51, cap: 39 },
] as const;

/** One sheet's pixels: RGBA, white ink, coverage in alpha - what the engine premultiplies. */
export function sheetPixels(name: string, draw: (ctx: CanvasRenderingContext2D, sheet: typeof SHEETS[number]) => void): Sheet {
  const sheet = SHEETS.find((s) => s.name === name)!;
  const w = sheet.cw * 16, h = sheet.ch * 4;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#fff";
  draw(ctx, sheet);
  const rgba = new Uint8Array(ctx.getImageData(0, 0, w, h).data);
  for (let j = 0; j < rgba.length; j += 4) rgba[j] = rgba[j + 1] = rgba[j + 2] = 255;
  return { name, cw: sheet.cw, ch: sheet.ch, cols: 16, rows: 4, w, h, rgba };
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

/** Rasterise the ASCII cells of `family` into a text layer (.dpf bytes). */
export function fontToTextLayer(family: string): Uint8Array {
  const sheets = SHEETS.map((s) => sheetPixels(s.name, (ctx, sheet) => {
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
  }));
  return buildDpf(sheets);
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

/** Draw a line of codes from a sheet, 2x, the way the overlay would. */
export function drawRow(canvas: HTMLCanvasElement, sheet: Sheet, codes: number[], scale = 2): void {
  const w = sheet.cw * codes.length;
  const flat = document.createElement("canvas");
  flat.width = w;
  flat.height = sheet.ch;
  const fctx = flat.getContext("2d")!;
  const img = fctx.createImageData(w, sheet.ch);
  const first = sheet.rows === 4 ? TEXT_LO : 0;
  codes.forEach((code, i) => {
    const idx = code - first;
    const r = Math.floor(idx / 16), c = idx % 16;
    for (let y = 0; y < sheet.ch; y++) {
      for (let x = 0; x < sheet.cw; x++) {
        const src = (((r * sheet.ch + y) * sheet.w) + c * sheet.cw + x) * 4;
        const dst = (y * w + i * sheet.cw + x) * 4;
        img.data[dst] = 255; img.data[dst + 1] = 255; img.data[dst + 2] = 255;
        img.data[dst + 3] = sheet.rgba[src + 3];
      }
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
