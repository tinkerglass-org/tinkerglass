import { authorNames, modMaturity, supportsFirmware, type Manifest, type ModMaturity } from "#core/mod/manifest.ts";
import { device } from "#core/contract.ts";
import { compareModCounts, type KnownMod } from "#core/mod/proxy.ts";
import type { ModSource } from "#core/mod/source.ts";
import type { InstalledMod } from "#core/mod/installed.ts";
import { gt, prerelease, rcompare, satisfies, valid } from "semver";

export type ListedMod =
  | { kind: "local"; mod: { id: string; directory: string; manifest?: Manifest } }
  | { kind: "installed"; mod: InstalledMod }
  | { kind: "remote"; mod: KnownMod };

export const modSelectionKey = (mod: Pick<KnownMod, "source" | "id">) => `${mod.source.url}\0${mod.id}`;
export const modVariantKey = (mod: Pick<KnownMod, "tag" | "sha256">) => `${mod.tag}:${mod.sha256}`;

export function isInstalledRelease(mod: KnownMod, installed: InstalledMod[]): boolean {
  return installed.some((item) => item.id === mod.id && item.release?.identity.source === mod.source.url &&
    item.release.identity.tag === mod.tag && item.release.identity.sha256 === mod.sha256);
}

export function availableUpdates(mod: InstalledMod, choices: KnownMod[]): KnownMod[] {
  if (!mod.release || !valid(mod.version)) return [];
  const updates = choices.filter((choice) => choice.id === mod.id &&
    choice.source.url === mod.release!.identity.source && choice.yanked === undefined &&
    !prerelease(choice.version) && gt(choice.version, mod.version));
  if (!updates.length) return [];
  updates.sort((a, b) => rcompare(a.version, b.version) || a.tag.localeCompare(b.tag) || a.sha256.localeCompare(b.sha256));
  return updates.filter((choice) => choice.version === updates[0].version);
}

export function marketplaceSelection(
  mod: KnownMod, selected: boolean, installed: InstalledMod[], requests: KnownMod[], removed: string[],
): { requests: KnownMod[]; removed: string[] } {
  const previous = installed.find((item) => item.id === mod.id);
  const next = requests.filter((item) => item.id !== mod.id);
  if (selected) return { requests: next, removed: previous?.release?.identity.source === mod.source.url
    ? [...new Set([...removed, mod.id])] : removed };
  return {
    requests: isInstalledRelease(mod, installed) ? next : [...next, mod],
    removed: removed.filter((id) => id !== mod.id),
  };
}

export function catalogChoices<T extends KnownMod & { trusted: boolean }>(
  mods: T[], installed: InstalledMod[], allowUntrusted: boolean, platform: string, firmware: string, allowUnknown = false, sdk = device.sdk,
): T[] {
  const permitted = mods.filter((mod) => allowUntrusted || mod.trusted);
  const compatible = compatibleReleases(permitted, platform, firmware, allowUnknown, sdk);
  const selected = new Set(compatible);
  return mods.filter((mod) => selected.has(mod) || permitted.includes(mod) && isInstalledRelease(mod, installed))
    .sort((a, b) => rcompare(a.version, b.version) || a.tag.localeCompare(b.tag));
}

export function compatibleManifest(manifest: Manifest, platform: string, firmware: string, allowUnknown = false, sdk = device.sdk): boolean {
  if (!firmware) return allowUnknown;
  if (manifest.schema === 2) return !manifest.firmware || manifest.firmware.includes(firmware);
  if (!satisfies(sdk, manifest.sdk)) return false;
  const normalized = firmware.split(".").map((part) => String(Number(part))).join(".");
  if (!valid(normalized)) throw new Error("The connected goggles have an invalid firmware version.");
  return supportsFirmware(manifest, platform, firmware);
}

export function compatibleReleases(mods: KnownMod[], platform: string, firmware: string, allowUnknown = false, sdk = device.sdk): KnownMod[] {
  return mods.filter((mod) => mod.yanked === undefined &&
    compatibleManifest(mod.manifest, platform, firmware, allowUnknown, sdk))
    .sort((a, b) => rcompare(a.version, b.version) || a.tag.localeCompare(b.tag));
}

export function catalogReleases(mods: KnownMod[], variants: Record<string, string>): KnownMod[] {
  const grouped = new Map<string, KnownMod[]>();
  for (const mod of mods) {
    const key = modSelectionKey(mod);
    const releases = grouped.get(key) ?? [];
    releases.push(mod);
    grouped.set(key, releases);
  }
  return [...grouped.entries()].map(([key, releases]) =>
    releases.find((mod) => modVariantKey(mod) === variants[key]) ?? releases[0]);
}

export function spdxLicenseUrl(license: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(license) ||
      /^(?:LicenseRef-|DocumentRef-|NONE$|NOASSERTION$)/i.test(license)) return null;
  return `https://spdx.org/licenses/${license}.html`;
}

export function safeModLink(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function isGitHubSource(source: ModSource | undefined, url: string | null): boolean {
  return !!source || !!url && new URL(url).hostname === "github.com";
}

export function filterMods(
  mods: ListedMod[], query: string, origin: "all" | "local" | "remote",
  status: "all" | ModMaturity, sort: "name" | "stars" | "downloads" | "attestations" | "author",
  attested: "all" | "yes" | "no" = "all",
): ListedMod[] {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  return mods.filter(({ kind, mod }) => {
    const itemOrigin = kind === "installed" ? (mod.release ? "remote" : "local") : kind;
    if (origin !== "all" && itemOrigin !== origin) return false;
    const manifest = kind === "installed" ? mod.release?.manifest ?? mod.local?.meta.manifest : mod.manifest;
    if (status !== "all" && (!manifest || modMaturity(manifest) !== status)) return false;
    const count = kind === "remote" ? mod.attestations : 0;
    if (attested === "yes" && !count || attested === "no" && count) return false;
    const text = [
      mod.id, manifest?.name, manifest?.summary, manifest?.description, manifest?.version,
      manifest?.license, ...(manifest ? authorNames(manifest) : []),
      ...(manifest?.schema === 3 ? Object.entries(manifest.platforms).flat() : manifest?.firmware ?? []),
      ...(manifest?.capabilities ?? []), manifest?.schema === 3 ? manifest.sdk : undefined,
      ...Object.entries(manifest?.requires ?? {}).flat(), ...Object.entries(manifest?.conflicts ?? {}).flat(),
      kind === "remote" ? mod.source.url : undefined,
    ].filter((value): value is string => typeof value === "string").join(" ").toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  }).sort((a, b) => {
    if (sort === "attestations") {
      const order = compareModCounts(a.kind === "remote" ? a.mod.attestations : null, b.kind === "remote" ? b.mod.attestations : null);
      if (order) return order;
    }
    if (sort === "stars" || sort === "downloads") {
      const order = compareModCounts(a.kind === "remote" ? a.mod[sort] : null, b.kind === "remote" ? b.mod[sort] : null);
      if (order) return order;
    }
    const manifestFor = (item: ListedMod) => item.kind === "installed"
      ? item.mod.release?.manifest ?? item.mod.local?.meta.manifest : item.mod.manifest;
    if (sort === "author") {
      const aManifest = manifestFor(a), bManifest = manifestFor(b);
      const aAuthor = aManifest && authorNames(aManifest)[0];
      const bAuthor = bManifest && authorNames(bManifest)[0];
      if (!aAuthor && bAuthor) return 1;
      if (aAuthor && !bAuthor) return -1;
      if (aAuthor && bAuthor) {
        const order = aAuthor.localeCompare(bAuthor);
        if (order) return order;
      }
    }
    return (manifestFor(a)?.name ?? a.mod.id).localeCompare(manifestFor(b)?.name ?? b.mod.id)
      || a.mod.id.localeCompare(b.mod.id)
      || a.kind.localeCompare(b.kind)
      || (a.kind === "remote" && b.kind === "remote" ? a.mod.source.url.localeCompare(b.mod.source.url) : 0);
  });
}

export const maturityLabel = (maturity: ModMaturity) =>
  maturity === "eol" ? "End of Life" : maturity[0].toUpperCase() + maturity.slice(1);
