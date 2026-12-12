<script lang="ts">
  import { onMount } from "svelte";
  import { resolve } from "$app/paths";
  import { app } from "#web/app.svelte.ts";
  import { device } from "#core/contract.ts";
  import type { Manifest, ModMaturity } from "#core/mod/manifest.ts";
  import type { InstalledMod } from "#core/mod/installed.ts";
  import { listKnownMods, type CatalogMod, type KnownMod } from "#web/mod-proxy.ts";
  import { availableUpdates, catalogChoices, catalogReleases, compatibleManifest, filterMods, isInstalledRelease, modSelectionKey, modVariantKey, type ListedMod } from "#web/mod-catalog.ts";
  import AvailableMod from "./AvailableMod.svelte";

  type LocalMod = { id: string; directory: string; manifest?: Manifest };
  let { onselect, onversion, onkeep, selectedVariants = {}, disabled = false, selected = [], revision = 0, locals = [], selectedLocal = [], onselectLocal, browseAllWhenDisconnected = false, installed = [], removed = [], onselectInstalled }: {
    onselect?: (mod: KnownMod, selected: boolean) => void; onversion?: (mod: KnownMod) => void;
    onkeep?: (id: string) => void;
    selectedVariants?: Record<string, string>; disabled?: boolean; selected?: string[]; revision?: number;
    locals?: LocalMod[]; selectedLocal?: string[]; onselectLocal?: (id: string) => void;
    browseAllWhenDisconnected?: boolean;
    installed?: InstalledMod[]; removed?: string[]; onselectInstalled?: (id: string, selected: boolean) => void;
  } = $props();
  let mods = $state<CatalogMod[]>([]);
  const firmwareVersion = $derived(app.fw?.version ?? "");
  const sdk = $derived(app.bundle?.meta.sdk ?? device.sdk);
  let variants = $state<Record<string, string>>({});
  let loading = $state(true);
  let error = $state("");
  let query = $state("");
  let origin = $state<"all" | "local" | "remote">("all");
  let status = $state<"all" | ModMaturity>("all");
  let attested = $state<"all" | "yes" | "no">("all");
  let sort = $state<"name" | "stars" | "downloads" | "attestations" | "author">("name");
  let loadRevision = 0;
  const permitted = $derived(mods.filter((mod) => app.allowUnattested || mod.trusted));
  const choices = $derived(catalogChoices(mods, installed, app.allowUnattested, device.platform, firmwareVersion, browseAllWhenDisconnected, sdk));
  const installedVariants = $derived(Object.fromEntries(choices.filter((mod) => isInstalledRelease(mod, installed))
    .map((mod) => [modSelectionKey(mod), modVariantKey(mod)])));
  function versionsFor(mod: KnownMod) {
    return choices.filter((choice) => choice.source.url === mod.source.url && choice.id === mod.id);
  }
  function chooseVersion(mod: KnownMod) {
    variants = { ...variants, [modSelectionKey(mod)]: modVariantKey(mod) };
    onversion?.(mod);
  }
  const available = $derived.by<ListedMod[]>(() => [
    ...locals.filter((mod) => app.allowUnattested && !!mod.manifest && compatibleManifest(mod.manifest, device.platform, firmwareVersion, browseAllWhenDisconnected, sdk))
      .map((mod): ListedMod => ({ kind: "local", mod })),
    ...(app.allowUnattested && onselectInstalled ? installed.filter((mod) => !permitted.some((item) =>
      item.id === mod.id && item.source.url === mod.release?.identity.source &&
      item.tag === mod.release.identity.tag && item.sha256 === mod.release.identity.sha256))
      .map((mod): ListedMod => ({ kind: "installed", mod })) : []),
    ...(!loading && !error ? catalogReleases(choices, { ...variants, ...installedVariants, ...selectedVariants }) : [])
      .map((mod): ListedMod => ({ kind: "remote", mod })),
  ]);
  const visible = $derived(filterMods(available, query, origin, status, sort, attested));

  async function load() {
    const current = ++loadRevision;
    loading = true; error = "";
    try {
      const result = await listKnownMods();
      if (current === loadRevision) mods = result;
    } catch (e) {
      if (current === loadRevision) error = e instanceof Error ? e.message : String(e);
    } finally {
      if (current === loadRevision) loading = false;
    }
  }
  onMount(() => { void load(); });
  $effect(() => { if (revision) void load(); });
</script>

<p class="small muted">By default, only mods with verified official build provenance are shown. Mods run with device privileges.</p>
{#if browseAllWhenDisconnected && !firmwareVersion}<p class="small muted">Connect goggles to filter by firmware compatibility.</p>{/if}
<div class="catalog-controls">
  <label>Search mods
    <input type="search" bind:value={query} placeholder="Name, author, description…" />
  </label>
  <label>Source
    <select bind:value={origin}>
      <option value="all">All sources</option><option value="local">Local</option><option value="remote">Remote</option>
    </select>
  </label>
  <label>Stability
    <select bind:value={status}>
      <option value="all">All mods</option><option value="stable">Stable</option>
      <option value="alpha">Alpha</option><option value="beta">Beta</option><option value="eol">End of life</option>
    </select>
  </label>
  <label>Attestations
    <select bind:value={attested}>
      <option value="all">Any</option><option value="yes">Attested</option><option value="no">Not attested</option>
    </select>
  </label>
  <label>Sort by
    <select bind:value={sort}>
      <option value="name">Name</option><option value="stars">Stars</option><option value="downloads">Downloads</option><option value="attestations">Attestations</option>
      <option value="author">Author</option>
    </select>
  </label>
</div>
{#if loading}<p class="empty small muted" role="status">Loading known mods…</p>
{:else if error}<div class="empty"><p role="alert">{error}</p><button onclick={load}>Retry</button></div>
{:else if !available.length}<p class="empty small muted" role="status">No mods available.</p>
{/if}
{#if available.length && !visible.length}<p class="empty small muted" role="status">No mods match these filters.</p>{/if}
{#if visible.length}
  <p class="small muted" aria-live="polite">Showing {visible.length} of {available.length} mods.</p>
  <ul class="mods" aria-label="Available mods">
    {#each visible as item (item.kind === "local" ? `local:${item.mod.id}` : item.kind === "installed" ? `installed:${item.mod.id}` : `remote:${modSelectionKey(item.mod)}`)}
      <li>
        {#if item.kind === "local"}
          <AvailableMod id={item.mod.id} manifest={item.mod.manifest} local selected={selectedLocal.includes(item.mod.id)}
            detailHref={resolve("/mod/local/[[dir]]", item.mod.directory ? { dir: encodeURIComponent(item.mod.directory) } : {})}
            {disabled} onselect={onselectLocal ? () => onselectLocal?.(item.mod.id) : undefined} />
        {:else if item.kind === "installed"}
          {@const isSelected = !removed.includes(item.mod.id) && !selectedLocal.includes(item.mod.id) && !selected.some((key) => key.endsWith(`\0${item.mod.id}`))}
          <AvailableMod id={item.mod.id} version={item.mod.version} manifest={item.mod.release?.manifest ?? item.mod.local?.meta.manifest}
            local={!!item.mod.local} selected={isSelected} {disabled}
            onselect={() => onselectInstalled?.(item.mod.id, isSelected)} />
        {:else}
          {@const key = modSelectionKey(item.mod)}
          {@const previous = installed.find((mod) => mod.id === item.mod.id && mod.release?.identity.source === item.mod.source.url)}
          {@const updates = previous ? availableUpdates(previous, versionsFor(item.mod)) : []}
          {@const isSelected = selected.includes(key) || !!installedVariants[key] && !removed.includes(item.mod.id) && !selectedLocal.includes(item.mod.id) &&
            !selected.some((other) => other !== key && other.endsWith(`\0${item.mod.id}`))}
          <AvailableMod id={item.mod.id} manifest={item.mod.manifest} source={item.mod.source}
            tag={item.mod.tag} sha256={item.mod.sha256} stars={item.mod.stars} downloads={item.mod.downloads} attestations={item.mod.attestations}
            versions={versionsFor(item.mod)}
            onversion={(variant) => {
              const mod = versionsFor(item.mod).find((choice) => modVariantKey(choice) === variant);
              if (mod) chooseVersion(mod);
            }}
            detailHref={`${resolve("/mod/[host]/[owner]/[repo]/[tag]", { host: new URL(item.mod.source.url).hostname, owner: item.mod.source.owner, repo: item.mod.source.repo, tag: item.mod.tag })}?mod=${encodeURIComponent(item.mod.id)}&sha256=${item.mod.sha256}`}
            yanked={item.mod.yanked} selected={isSelected} {disabled}
            onselect={onselect ? () => onselect?.(item.mod, isSelected) : undefined}>
            {#if isSelected && selectedVariants[key] && selectedVariants[key] !== modVariantKey(item.mod)}
              <p role="alert">Selected release variant is no longer available or compatible. Select another version.</p>
              <button type="button" {disabled} onclick={() => chooseVersion(item.mod)}>Use {item.mod.tag}</button>
            {/if}
            {#if onkeep && previous && updates.length && isSelected}
              <div class="update">
                <p class="small">Update available: {updates[0].version} (installed: {previous.version})</p>
                <div class="row">
                  <button type="button" {disabled} aria-pressed={!selectedVariants[key]} onclick={() => onkeep?.(previous.id)}>Keep {previous.version}</button>
                  {#if updates.length === 1}
                    <button type="button" {disabled} aria-pressed={selectedVariants[key] === modVariantKey(updates[0])}
                      onclick={() => chooseVersion(updates[0])}>Install {updates[0].version}</button>
                  {:else}
                    <span class="small">Choose an update variant above.</span>
                  {/if}
                </div>
              </div>
            {/if}
          </AvailableMod>
        {/if}
      </li>
    {/each}
  </ul>
{/if}

<style>
  .catalog-controls { display: grid; grid-template-columns: minmax(200px, 2fr) repeat(4, minmax(135px, 1fr)); gap: 12px; }
  .catalog-controls label { display: grid; gap: 5px; font-size: 13px; font-weight: 620; min-width: 0; }
  .catalog-controls input, .catalog-controls select { width: 100%; min-width: 0; }
  .catalog-controls input { font: inherit; font-size: 15px; padding: 9px 11px; border-radius: 10px;
    border: 1px solid var(--line-strong); background: var(--surface); color: var(--ink); }
  @media (max-width: 700px) {
    .catalog-controls { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .catalog-controls label:first-child { grid-column: 1 / -1; }
    .catalog-controls input { font-size: 16px; }
  }
  .mods { list-style: none; margin: 0; padding: 0; display: grid; gap: 14px;
    grid-template-columns: repeat(auto-fit, minmax(min(290px, 100%), 1fr)); }
  .empty { display: grid; justify-items: start; gap: 10px; padding: 18px; border: 1px dashed var(--line-strong);
    border-radius: var(--r); background: var(--surface); }
  .update { display: grid; gap: 8px; }
</style>
