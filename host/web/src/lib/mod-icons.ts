import { sha256Hex, type Bundle } from "#core/bundle.ts";
import { MAX_MENU_ICON_BYTES, menuIconPath, menuIconPng } from "#core/mod/icon.ts";
import { installedPath, type InstalledMod, type InstalledMods } from "#core/mod/installed.ts";
import type { Manifest } from "#core/mod/manifest.ts";
import { modProxyIconUrl, type ModVariantSelection } from "#core/mod/proxy.ts";
import { proxyUrl } from "./mod-proxy.ts";

export type IconSource = Pick<Bundle, "files"> | ModVariantSelection | InstalledMods;
// The rail and the settings card share the same installed mod in a snapshot.
const installed = new WeakMap<InstalledMod, Promise<Uint8Array<ArrayBuffer> | undefined>>();

/** Match the build on screen. An installed mod can be local or offline, so use only its indexed asset. */
export async function modIcon(
  manifest: Manifest | undefined, source: IconSource | null | undefined,
  read?: (path: string, limit: number) => Promise<Uint8Array | null>,
): Promise<string | Uint8Array<ArrayBuffer> | undefined> {
  if (!manifest || !source) return;
  const path = menuIconPath(manifest);
  if (!path) return;
  if ("files" in source) return menuIconPng(source.files.get(path));
  if ("sha256" in source)
    return modProxyIconUrl(proxyUrl(), source.source, source.tag, source.id, source.sha256);
  const mod = source.mods.find((m) => m.id === manifest.id);
  if (!mod || !read) return;
  const file = (mod.release?.files ?? mod.local?.meta.files)?.find((item) => item.path === path);
  if (!file || !Number.isSafeInteger(file.size) || file.size < 12 || file.size > MAX_MENU_ICON_BYTES) return;
  let pending = installed.get(mod);
  if (!pending) {
    pending = read(installedPath(source, path), file.size + 1).then(async (bytes) => {
      if (!bytes || bytes.length !== file.size || await sha256Hex(bytes) !== file.sha256) return;
      return menuIconPng(bytes);
    }).catch(() => { installed.delete(mod); return undefined; });
    installed.set(mod, pending);
  }
  return pending;
}
