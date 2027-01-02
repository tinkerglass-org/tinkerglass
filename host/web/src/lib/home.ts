// What the start page shows of the marketplace, and its analog channels.
import {
  catalogChoices, catalogReleases, filterMods, mergeRepositories, modSelectionKey, picturedRelease, type ListedMod,
} from "#web/mod-catalog.ts";
import { device, targetPlatform } from "#core/contract.ts";
import type { CatalogMod, KnownMod } from "#web/mod-proxy.ts";

/** The 5.8 GHz analog channels in MHz, 1 to 8 of each band. */
export const BANDS = {
  R: [5658, 5695, 5732, 5769, 5806, 5843, 5880, 5917],
  F: [5740, 5760, 5780, 5800, 5820, 5840, 5860, 5880],
  E: [5705, 5685, 5665, 5645, 5885, 5905, 5925, 5945],
  B: [5733, 5752, 5771, 5790, 5809, 5828, 5847, 5866],
  A: [5865, 5845, 5825, 5805, 5785, 5765, 5745, 5725],
} as const;
export const CHANNELS = Object.entries(BANDS).flatMap(([band, all]) => all.map((mhz, i) => ({ id: `${band}${i + 1}`, mhz })));

export interface HomeMod { mod: KnownMod; /** the release whose pictures stand for it */ pictured: KnownMod }
export interface HomeCatalog { mods: number; makers: number; search: (query: string) => HomeMod[] }

/** Everything listed counts; `search` finds what the Mods page shows without goggles and its developer mode: trusted
 *  mods, no alpha releases. */
export function homeCatalog(mods: CatalogMod[], platform: string = targetPlatform(), sdk = device.sdk): HomeCatalog {
  const offered = mods.filter((mod) => mod.yanked === undefined);
  const choices = catalogChoices(offered, [], false, platform, "", true, sdk, false);
  // newest first: a repository that renamed its mod's ID still lists the old one
  const names = new Set<string>();
  const releases = catalogReleases(choices, {}).filter(({ source, manifest }) => {
    const key = `${source.url}\0${manifest.name}`;
    return !names.has(key) && !!names.add(key);
  });
  const items = mergeRepositories(releases, () => undefined).map((mod): ListedMod => ({ kind: "remote", mod }));
  return {
    mods: new Set(offered.map((mod) => mod.id)).size,
    makers: new Set(offered.map((mod) => mod.source.owner.toLowerCase())).size,
    search: (query) => filterMods(items, query, "all", "all", "downloads").flatMap((item) => item.kind === "remote"
      ? [{ mod: item.mod, pictured: picturedRelease(item.mod, choices.filter((other) => modSelectionKey(other) === modSelectionKey(item.mod))) }]
      : []),
  };
}
