import { isCore, isExperimental } from "#core/mod/manifest.ts";
import type { LocalPlan, MarketplaceChange } from "#core/mod/plan.ts";
import type { Plan } from "#core/plan.ts";

export function reviewWarnings(prepared: {
  plan: Pick<Plan, "mods">; changes: (LocalPlan["changes"][number] | MarketplaceChange)[];
}, trustedIds: readonly string[] = []) {
  const mods = prepared.plan.mods.filter(({ manifest }) => !isCore(manifest.id));
  const experimental = mods.filter(({ manifest }) => isExperimental(manifest)).map(({ manifest }) => manifest.name);
  const untrusted = prepared.changes.filter(({ id, to }) => to?.localSha256 || to?.identity && !trustedIds.includes(id))
    .map(({ id }) => mods.find(({ manifest }) => manifest.id === id)?.manifest.name ?? id);
  return { experimental, untrusted };
}
