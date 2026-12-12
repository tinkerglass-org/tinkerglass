import {
  announceProxiedMod, downloadProxiedMod, fetchProxiedAttestations, listKnownMods as listMods,
  modProxyArchiveUrl, type KnownMod, type ModVariantSelection, type ProxiedDownloadOptions,
} from "#core/mod/proxy.ts";
import { modSource, type ModSource } from "#core/mod/source.ts";
import { device } from "#core/contract.ts";
import { compatibleManifest } from "#web/mod-catalog.ts";
import { decodeStatement, GITHUB_ACTIONS_ISSUER, verifyAttestation } from "#core/sigstore.ts";
import proxyContract from "../../../../contract/mod-proxy.json" with { type: "json" };

export type CatalogMod = KnownMod & { trusted: boolean };

function officialSource(source: ModSource): boolean {
  return source.url === `https://github.com/${proxyContract.trusted_github_owner}/${source.repo}` &&
    source.owner === proxyContract.trusted_github_owner;
}

export async function verifiedBuildProvenance(bundle: unknown, source: ModSource, tag: string, digest: string): Promise<boolean> {
  const verdict = await verifyAttestation(bundle, digest, {
    issuer: GITHUB_ACTIONS_ISSUER, repository: source.url, ref: `refs/tags/${tag}`,
  });
  return verdict.verified && decodeStatement(bundle).predicateType === "https://slsa.dev/provenance/v1";
}

export async function trustedMod(source: ModSource, tag: string, id: string, digest: string): Promise<boolean> {
  if (!officialSource(source)) return false;
  for (const { bundle } of await loadAttestations(source, tag, id, digest))
    if (await verifiedBuildProvenance(bundle, source, tag, digest)) return true;
  return false;
}

export function proxyUrl(): string {
  const configured: string = import.meta.env?.VITE_TG_MOD_PROXY || "https://api.tinkerglass.org";
  const base = new URL(import.meta.env?.BASE_URL || "/", location.origin);
  return new URL(configured, base).href.replace(/\/$/, "");
}

async function marketplaceRequest<T>(request: () => Promise<T>): Promise<T> {
  try { return await request(); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(message.replace(/\b(?:mod )?proxy\b/gi, "marketplace"), { cause: error });
  }
}

export const listKnownMods = async (): Promise<CatalogMod[]> => {
  const mods = await marketplaceRequest(() => listMods(proxyUrl(), true));
  return Promise.all(mods.map(async (mod) => ({
    ...mod, trusted: mod.attestations > 0 && await trustedMod(mod.source, mod.tag, mod.id, mod.sha256),
  })));
};
export const proxiedArchiveUrl = (source: ModSource, tag: string, id: string, digest: string) =>
  modProxyArchiveUrl(proxyUrl(), source, tag, id, digest);
export const loadAttestations = (source: ModSource, tag: string, id: string, digest: string) =>
  marketplaceRequest(() => fetchProxiedAttestations(proxyUrl(), source, tag, id, digest));
export const downloadBrowserMod = async (
  source: ModSource, tag?: string, unattested = false,
  variant: Partial<Pick<ModVariantSelection, "id" | "sha256">> & Pick<ProxiedDownloadOptions, "compatibility" | "installed"> = {},
) => {
  if (!unattested && !officialSource(source))
    throw new Error(`${source.url}: untrusted mods require the Developer setting`);
  const release = await marketplaceRequest(() => downloadProxiedMod(proxyUrl(), source, tag, {
    unattested, ...(variant.id ? { modId: variant.id } : {}), ...(variant.sha256 ? { sha256: variant.sha256 } : {}),
    ...(variant.installed ? { installed: variant.installed } : {}),
    ...(variant.compatibility ? { compatibility: variant.compatibility } : {}),
  }));
  if (!unattested && !await trustedMod(source, release.tag, release.mod.meta.manifest.id, release.digest))
    throw new Error(`${source.url}@${release.tag}: no valid official build provenance attestation`);
  return release;
};

export function downloadSelectedMod(selection: ModVariantSelection, unattested = false) {
  return downloadBrowserMod(selection.source, selection.tag, unattested,
    { id: selection.id, sha256: selection.sha256 });
}

export async function addBrowserRepository(
  input: string, selected: string[], firmware: string, sdk = device.sdk, unattested = false,
): Promise<KnownMod[]> {
  const url = input.trim();
  if (/\s/.test(url)) throw new Error("Enter one repository URL at a time.");
  const source = modSource(url);
  if (selected.includes(source.url)) throw new Error("This repository is already selected.");
  if (!firmware) throw new Error("Connect goggles with a known firmware version before adding a repository.");
  if (!unattested && !officialSource(source))
    throw new Error(`${source.url}: untrusted mods require the Developer setting`);
  const proxy = proxyUrl();
  const tag = await marketplaceRequest(() => announceProxiedMod(proxy, source));
  const mods = await marketplaceRequest(() => listMods(proxy, true));
  const releaseMods = mods.filter((item) => item.source.url === source.url && item.tag === tag);
  const compatible = releaseMods.filter((mod) => mod.yanked === undefined &&
    compatibleManifest(mod.manifest, device.platform, firmware, false, sdk));
  if (!compatible.length) {
    const reason = releaseMods.length && releaseMods.every((mod) => mod.yanked !== undefined)
      ? releaseMods[0].yanked : undefined;
    throw new Error(reason !== undefined ? `marketplace: yanked${reason ? `: ${reason}` : ""}` : releaseMods.length
      ? "No non-yanked variants are compatible with the connected goggles and SDK."
      : "marketplace announcement contained no mods");
  }
  const selectedMods: KnownMod[] = [];
  for (const id of new Set(compatible.map((mod) => mod.id))) {
    const release = await downloadBrowserMod(source, tag, unattested, {
      id, compatibility: { platform: device.platform, firmware, sdk },
    });
    const mod = compatible.find((item) => item.id === id && item.sha256 === release.digest);
    if (!mod) throw new Error(`${id}: marketplace catalog changed; select a variant explicitly`);
    selectedMods.push(mod);
  }
  return selectedMods;
}

export type { KnownMod } from "#core/mod/proxy.ts";
