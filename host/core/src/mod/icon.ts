import { device } from "../contract.ts";
import { encodePng } from "../png.ts";
import { modRoot, type Manifest } from "./manifest.ts";

const side = device.limits.menu_icon_px;
export const MAX_MENU_ICON_BYTES = 12 + side * side * 4;

/** The first menu icon under this mod's own assets, in bundle and release coordinates. */
export function menuIconPath(manifest: Manifest): string | undefined {
  for (const { icon } of manifest.menu ?? []) {
    if (icon?.startsWith("assets/") && !icon.split("/").some((part) => !part || part === "." || part === ".."))
      return `${modRoot(manifest.id)}/${icon}`;
  }
}

/** core.menu's NC01 format. Only re-encoded pixels ever reach an image element. */
export function menuIconPng(bytes?: Uint8Array): Uint8Array<ArrayBuffer> | undefined {
  if (!bytes || bytes.length < 12 || bytes.length > MAX_MENU_ICON_BYTES) return;
  const header = new DataView(bytes.buffer, bytes.byteOffset, 12);
  if (header.getUint32(0) !== 0x4e433031) return; // NC01
  const w = header.getUint32(4, true), h = header.getUint32(8, true);
  if (!w || w > side || !h || h > side || bytes.length !== 12 + w * h * 4) return;
  return encodePng(w, h, bytes.subarray(12));
}

export function bundledIcon(manifest: Manifest, files: ReadonlyMap<string, Uint8Array>) {
  const path = menuIconPath(manifest);
  return path ? menuIconPng(files.get(path)) : undefined;
}
