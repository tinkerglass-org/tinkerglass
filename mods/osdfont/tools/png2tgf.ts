// Convert a Betaflight font picture (an msp-osd / Walksnail column PNG) to a .tgf for the osdfont
// mod. Usage: node mods/osdfont/tools/png2tgf.ts <in.png> <out.tgf> [--target=hd|auto] [--preview=out.png]
//
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { checkPixels, checkTgf, convertFont, detectLayout, previewOver, TARGETS, type Target } from "../web/convert.ts";
import { decodePng, encodePng } from "./png.ts";

const USAGE = "usage: png2tgf <in.png> <out.tgf> [--target=hd|auto] [--preview=out.png]";

/** The CLI; exported so the tests run it (and typecheck it). Returns the exit code. */
export function main(argv: string[]): number {
  const pos = argv.filter((a) => !a.startsWith("--"));
  const opt = new Map(argv.filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=", 2) as [string, string]));
  const target = (opt.get("target") ?? "hd") as Target;
  for (const k of opt.keys()) if (k !== "target" && k !== "preview") { console.error(`unknown option --${k}\n${USAGE}`); return 2; }
  if (pos.length !== 2 || !(target in TARGETS)) { console.error(USAGE); return 2; }
  const [input, output] = pos;

  const img = decodePng(readFileSync(input));
  const layout = detectLayout(img.width, img.height);
  const tgf = convertFont(img, target);
  const { code } = checkTgf(tgf, target);
  const problems = checkPixels(tgf, target);
  if (code !== 0 || problems.length) throw new Error(`internal: the result fails its checks (${code}; ${problems.join("; ")})`);
  writeFileSync(output, tgf);
  const t = TARGETS[target];
  console.log(`${input}: ${img.width}x${img.height}, ${layout.columns} column(s) of ${layout.glyph.w}x${layout.glyph.h} glyphs; used column 0, codes 0x00..0x9F`);
  console.log(`${output}: ${target} ${t.w}x${t.h}, cells ${t.cell.w}x${t.cell.h} (x${(t.cell.w / layout.glyph.w).toFixed(3)}), ${tgf.length} bytes, premultiplied BGRA`);
  const preview = opt.get("preview");
  if (preview) {
    writeFileSync(preview, encodePng(previewOver(tgf, target)));
    console.log(`${preview}: preview over dark grey`);
  }
  return 0;
}

// Run as a program (also through a symlink: Node reports the real path), not when imported.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`png2tgf: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
