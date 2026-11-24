// Installable app: the web app manifest and its icons. Both are prerendered endpoints
// (routes/manifest.webmanifest, routes/icons/[file]), generated at build time, so a preview can
// say so in its name and colour, and the PNGs need no image tool: the mark is drawn here.
import { encodePng } from "#core/png.ts";

/** Tokens from app.css (:root, light scheme) and its dark scheme; a test keeps them equal. */
export const COLORS = {
  bg: "#f6f5ff",
  accent: "#5b3df5",
  accentInk: "#ffffff",
  warn: "#8a5300",
  warnSoft: "#fbf1de",
} as const;
export const DARK = { bg: "#131030", warnSoft: "#33270f" } as const;

/** What Chrome needs to install (a 192 and a 512 px icon) plus a maskable one for Android's
 *  icon shapes. PNG, not SVG: Android's installed apps (WebAPKs) want bitmaps. */
export const ICONS = [
  { file: "icon-192.png", size: 192, purpose: "any" },
  { file: "icon-512.png", size: 512, purpose: "any" },
  { file: "maskable-512.png", size: 512, purpose: "maskable" },
] as const;
export type Icon = (typeof ICONS)[number];

export interface SiteKind {
  preview: boolean;
  pr?: string;
}

export interface WebManifest {
  name: string;
  short_name: string;
  description: string;
  start_url: string;
  scope: string;
  display: "standalone";
  background_color: string;
  theme_color: string;
  icons: { src: string; sizes: string; type: "image/png"; purpose: Icon["purpose"] }[];
}

/** The manifest. Its URLs are relative to the manifest itself (`<base>/manifest.webmanifest`),
 *  so one file works under any base path (TG_BASE, `tg web --base`). No `id`: it defaults to
 *  start_url, so each base path (and each preview origin) is an app of its own. */
export function webManifest(site: SiteKind): WebManifest {
  const pr = site.pr ? ` #${site.pr}` : "";
  return {
    name: site.preview ? `tinkerglass preview${pr} (unchecked code)` : "tinkerglass",
    short_name: site.preview ? `tg preview${pr}` : "tinkerglass",
    description: "Install and manage mods on DJI Goggles 3 over USB.",
    start_url: "app/",
    scope: "./",
    display: "standalone",
    background_color: COLORS.bg,
    theme_color: site.preview ? COLORS.warnSoft : COLORS.bg,
    icons: ICONS.map((i) => ({ src: `icons/${i.file}`, sizes: `${i.size}x${i.size}`, type: "image/png", purpose: i.purpose })),
  };
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
/** coverage of a pixel by a shape, from the signed distance (px) to its edge: 1 px anti-aliasing */
const cover = (sd: number) => Math.min(1, Math.max(0, 0.5 - sd));

/** The tinkerglass mark (the header's SVG: viewBox 32, ring r=10 with stroke 3, dot r=3.8) in
 *  white on a rounded square ("any") or a full square with the mark inside Android's safe
 *  circle ("maskable", radius 40 % of the size). Previews use the warning colour. */
export function iconRgba(size: number, purpose: Icon["purpose"], preview = false): Uint8Array {
  const [fr, fg, fb] = rgb(preview ? COLORS.warn : COLORS.accent);
  const [mr, mg, mb] = rgb(COLORS.accentInk);
  const unit = ((purpose === "maskable" ? 0.27 : 0.34) * size) / 11.5;   // ring's outer edge at 27 / 34 % of the size
  const ring = 10 * unit, half = 1.5 * unit, dot = 3.8 * unit;
  const c = size / 2, corner = 0.19 * size, inner = c - corner;
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5 - c, py = y + 0.5 - c;
      const d = Math.hypot(px, py);
      const qx = Math.abs(px) - inner, qy = Math.abs(py) - inner;
      const square = purpose === "maskable" ? 1
        : cover(Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - corner);
      const mark = Math.max(cover(Math.abs(d - ring) - half), cover(d - dot));
      const o = (y * size + x) * 4;
      out[o] = Math.round(fr + (mr - fr) * mark);
      out[o + 1] = Math.round(fg + (mg - fg) * mark);
      out[o + 2] = Math.round(fb + (mb - fb) * mark);
      out[o + 3] = Math.round(255 * square);
    }
  }
  return out;
}

export const iconPng = (icon: Icon, preview = false) => encodePng(icon.size, icon.size, iconRgba(icon.size, icon.purpose, preview));
