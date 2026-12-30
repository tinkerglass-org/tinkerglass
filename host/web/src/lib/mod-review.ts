import { isCore, isExperimental } from "#core/mod/manifest.ts";
import type { LocalPlan, MarketplaceChange } from "#core/mod/plan.ts";
import type { KnownMod } from "#core/mod/proxy.ts";
import type { Plan } from "#core/plan.ts";
import { lt, prerelease, valid } from "semver";

export function reviewWarnings(prepared: {
  plan: Pick<Plan, "mods">; changes: (LocalPlan["changes"][number] | MarketplaceChange)[];
}, trustedIds: readonly string[] = [],
  selections: readonly Pick<KnownMod, "id" | "source" | "tag" | "sha256" | "prerelease">[] = []) {
  const mods = prepared.plan.mods.filter(({ manifest }) => !isCore(manifest.id));
  const experimental = mods.filter(({ manifest }) => isExperimental(manifest)).map(({ manifest }) => manifest.name);
  const name = ({ id }: { id: string }) => mods.find(({ manifest }) => manifest.id === id)?.manifest.name ?? id;
  const untrusted = prepared.changes.filter(({ id, to }) => to?.localSha256 || to?.identity && !trustedIds.includes(id)).map(name);
  const previews = prepared.changes.filter(({ action, id, to }) => {
    const identity = to?.identity;
    if (action === "keep" || !identity) return false;
    return prerelease(to.version) || selections.some((mod) => mod.prerelease && mod.id === id &&
      mod.source.url === identity.source && mod.tag === identity.tag && mod.sha256 === identity.sha256);
  }).map(name);
  return { experimental, untrusted, previews };
}

/** A mod's `update` that goes to an older version is a downgrade. */
export function changeAction<T extends LocalPlan["changes"][number] | MarketplaceChange>(change: T): T["action"] | "downgrade" {
  const from = change.from?.version, to = change.to?.version;
  return change.action === "update" && valid(from) && valid(to) && lt(to!, from!) ? "downgrade" : change.action;
}

export type PlatformAction = "install" | "keep" | "update" | "downgrade";

/** What the plan does to tinkerglass itself; `downgrade` is the install flow's own verdict (build versions cannot be ordered here). */
export function platformAction(current: string | null, planned: string, downgrade = false): PlatformAction {
  if (current === null) return "install";
  if (current === planned) return "keep";
  return downgrade ? "downgrade" : "update";
}
