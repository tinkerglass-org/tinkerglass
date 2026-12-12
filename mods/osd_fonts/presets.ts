// The bundled presets, built from the sources in fonts/ when the bundle is built (mod.json
// build.generate): one .dpf per flight controller and font, assets/<fc>-<name>.dpf. Sources and
// licences: FONTS.md.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodePng } from "../../host/core/src/png.ts";
import { buildFcFile, gridGlyphs, sheetGlyphs, type Fc, type Glyphs } from "./web/atlas.ts";
import { decodeGlyphFolder, decodeMcm } from "./web/fontsheet.ts";

/** Betaflight's MAX7456 fonts (fonts/betaflight/<name>.mcm). */
export const MCM_FONTS = ["betaflight", "clarity", "default", "bold", "digital", "large", "vision"] as const;

/** The choices of `bf_font` and `inav_font` besides dji and uploaded, in menu order. */
export const PRESETS: Record<Fc, readonly string[]> = {
  bf: [...MCM_FONTS, "inav", "atkinson"],
  inav: ["inav", "atkinson"],
};

export type Sources = { mcm(name: string): Glyphs; inav(): Glyphs; atkinson(): Glyphs };

/** The sources under `dir` (the mod's directory), each decoded once. `outline: false` drops the
 *  black outline of the MAX7456 fonts (only the tests want that: it is the look of the old packs). */
export function sources(dir: string, opts: { outline?: boolean } = {}): Sources {
  const memo = new Map<string, Glyphs>();
  const once = (key: string, make: () => Glyphs) => memo.get(key) ?? memo.set(key, make()).get(key)!;
  return {
    mcm: (name) => once(`mcm:${name}`, () => gridGlyphs(decodeMcm(readFileSync(join(dir, "fonts/betaflight", `${name}.mcm`)), opts), false)),
    inav: () => once("inav", () => {
      const folder = join(dir, "fonts/inav/36x54");
      return gridGlyphs(decodeGlyphFolder(readdirSync(folder).map((name) => ({ name, bytes: readFileSync(join(folder, name)) }))), true);
    }),
    atkinson: () => once("atkinson", () => sheetGlyphs(["36x54", "44x66"].map((size) => {
      const [cw, ch] = size.split("x").map(Number);
      const img = decodePng(readFileSync(join(dir, "fonts/atkinson", `${size}.png`)));
      return { name: size, cw, ch, cols: 16, rows: img.h / ch, w: img.w, h: img.h, rgba: img.rgba };
    }), false, 0x20)),
  };
}

/** What a preset is made of: the canvas's own symbols (Betaflight's MAX7456 font or INAV's set),
 *  and the typeface's ASCII cells. The other MAX7456 fonts draw some symbols differently; the
 *  presets keep Betaflight's, so a typeface changes only the text. */
export function recipe(fc: Fc, name: string, src: Sources): { symbols: Glyphs; text?: Glyphs } {
  const native = fc === "bf" ? src.mcm("betaflight") : src.inav();
  if (name === "atkinson") return { symbols: native, text: src.atkinson() };
  if (name === "inav") return fc === "inav" ? { symbols: native } : { symbols: native, text: src.inav() };
  if (fc === "bf" && name === "betaflight") return { symbols: native };
  if (fc === "bf" && (MCM_FONTS as readonly string[]).includes(name)) return { symbols: native, text: src.mcm(name) };
  throw new Error(`no ${fc} preset ${name}`);
}

/** Every preset, file name -> bytes. */
export default function generate(dir: string): Record<string, Uint8Array> {
  const src = sources(dir);
  const out: Record<string, Uint8Array> = {};
  for (const fc of ["bf", "inav"] as const) {
    for (const name of PRESETS[fc]) {
      const { symbols, text } = recipe(fc, name, src);
      out[`${fc}-${name}.dpf`] = buildFcFile(fc, symbols, text);
    }
  }
  return out;
}
