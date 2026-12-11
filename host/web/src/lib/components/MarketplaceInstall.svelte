<script lang="ts">
  import { onMount } from "svelte";
  import { app, localMods, type MarketplacePreview } from "#web/app.svelte.ts";
  import { fitsRamInstall } from "#core/plan.ts";
  import type { KnownMod } from "#core/mod/proxy.ts";
  import type { InstalledMods } from "#core/mod/installed.ts";
  import { marketplaceSelection, modSelectionKey, modVariantKey } from "#web/mod-catalog.ts";
  import AddRepository from "./AddRepository.svelte";
  import ModCatalog from "./ModCatalog.svelte";
  import ExperimentalWarning from "./ExperimentalWarning.svelte";
  import ModReview from "./ModReview.svelte";

  let selectedMods = $state<KnownMod[]>([]);
  let selectedLocal = $state<string[]>([]);
  let files = $state<File[]>([]);
  let remove = $state<string[]>([]);
  let busy = $state(false);
  let adding = $state(false);
  let error = $state("");
  let catalogRevision = $state(0);
  let preview = $state<MarketplacePreview | null>(null);
  let snapshot = $state<InstalledMods | null>(null);
  let snapshotLoading = $state(true);
  let snapshotError = $state("");
  const installed = $derived(snapshot?.mods ?? []);
  const locals = $derived(localMods.map(({ id, directory }) => ({
    id, directory, manifest: app.bundle?.meta.mods.find((mod) => mod.manifest.id === id)?.manifest,
  })));
  const selected = $derived(selectedMods.map(modSelectionKey));
  const selectedVariants = $derived(Object.fromEntries(selectedMods.map((mod) => [modSelectionKey(mod), modVariantKey(mod)])));
  const sources = $derived([...new Set(selectedMods.map((mod) => mod.source.url))]);

  async function loadInstalled() {
    snapshotLoading = true; snapshotError = "";
    try { snapshot = await app.installedSnapshot(); }
    catch (e) { snapshotError = e instanceof Error ? e.message : String(e); }
    finally { snapshotLoading = false; }
  }
  onMount(() => { void loadInstalled(); });

  function toggleMod(mod: KnownMod, isSelected: boolean) {
    const next = marketplaceSelection(mod, isSelected, installed, selectedMods, remove);
    selectedMods = next.requests;
    remove = next.removed;
    selectedLocal = selectedLocal.filter((id) => id !== mod.id);
    preview = null;
  }
  function toggleLocal(id: string) {
    const wasSelected = selectedLocal.includes(id);
    selectedLocal = wasSelected ? selectedLocal.filter((item) => item !== id) : [...selectedLocal, id];
    selectedMods = selectedMods.filter((item) => item.id !== id);
    remove = wasSelected && installed.some((item) => item.id === id)
      ? [...new Set([...remove, id])] : remove.filter((item) => item !== id);
    preview = null;
  }
  function selectVersion(mod: KnownMod) {
    const key = modSelectionKey(mod);
    const previous = installed.find((item) => item.id === mod.id && item.release?.identity.source === mod.source.url);
    if (selected.includes(key) || previous && !remove.includes(mod.id) && !selectedLocal.includes(mod.id)) {
      selectedMods = selectedMods.filter((item) => item.id !== mod.id);
      if (!previous?.release || previous.release.identity.tag !== mod.tag || previous.release.identity.sha256 !== mod.sha256)
        selectedMods = [...selectedMods, mod];
    }
    preview = null;
  }
  function addMods(mods: KnownMod[]) {
    for (const mod of mods) {
      selectedMods = [...selectedMods.filter((item) => item.id !== mod.id), mod];
      selectedLocal = selectedLocal.filter((id) => id !== mod.id);
      remove = remove.filter((id) => id !== mod.id);
    }
    preview = null;
    catalogRevision++;
  }
  function removeSource(url: string) {
    selectedMods = selectedMods.filter((mod) => mod.source.url !== url);
    preview = null;
  }
  function keepVersion(id: string) {
    selectedMods = selectedMods.filter((mod) => mod.id !== id);
    remove = remove.filter((item) => item !== id);
    preview = null;
  }
  async function prepare() {
    busy = true; error = ""; preview = null;
    try { preview = await app.previewMarketplace(selectedMods, remove, files, snapshot, selectedLocal); }
    catch (e) { error = e instanceof Error ? e.message : String(e); }
    finally { busy = false; catalogRevision++; }
  }
  function apply(ram: boolean) {
    if (!preview) return;
    const selected = preview.prepared.plan.mods.filter((mod) => !mod.manifest.id.startsWith("core."))
      .map((mod) => mod.manifest.id);
    void app.install(selected, { ram, marketplace: preview, downgrade: !!preview.downgrade });
  }
</script>

<div class="install-page">
  <header class="card intro">
    <span class="eyebrow">Mod marketplace</span>
    <h2>Install mods</h2>
    <p class="muted">Choose mods, then preview your changes before installing or trying them.</p>
    {#if !app.status?.installed}<ExperimentalWarning />{/if}
    {#if app.legacy?.running}
      <p class="note warn" role="alert">natartos is running. Restart the goggles before installing.</p>
    {:else if app.legacy?.present}
      <p class="note plain">Installing replaces natartos. A temporary install leaves it alone.</p>
    {/if}
    <p class="small muted">Mods run with device privileges. Check each repository or ZIP before installing. Settings and data are preserved.</p>
  </header>

  <section class="section" aria-labelledby="marketplace-heading">
    <div class="section-heading">
      <div><h3 id="marketplace-heading">Available mods</h3><p class="small muted">Browse available mods or add your own.</p></div>
      <span class="pill accent">{installed.filter((mod) => !remove.includes(mod.id)).length + selectedMods.filter((mod) => !installed.some((item) => item.id === mod.id)).length + selectedLocal.filter((id) => !installed.some((item) => item.id === id)).length} selected</span>
    </div>
    {#if installed.length && !app.allowUnattested}
      <p class="small muted">Untrusted or unavailable installed mods are hidden. Enable untrusted mods in Developer settings to manage them.</p>
    {/if}
    {#if snapshotLoading}<p class="small muted" role="status">Loading installed mods…</p>
    {:else if snapshotError}<p role="alert">{snapshotError}</p><button onclick={loadInstalled}>Retry</button>
    {:else}
      <ModCatalog onselect={toggleMod} onversion={selectVersion} onkeep={keepVersion} {selectedVariants} disabled={busy || adding}
        {selected} {installed} {locals} {selectedLocal} onselectLocal={toggleLocal} removed={remove} onselectInstalled={(id, isSelected) => {
          remove = isSelected ? [...new Set([...remove, id])] : remove.filter((item) => item !== id);
          selectedMods = selectedMods.filter((item) => item.id !== id);
          selectedLocal = selectedLocal.filter((item) => item !== id);
          preview = null;
        }} revision={catalogRevision} />
    {/if}
  </section>

  {#if app.allowUnattested}
    <AddRepository {sources} disabled={busy || !!app.busy || snapshotLoading || !!snapshotError} onadd={addMods} onremove={removeSource} onbusychange={(value) => { adding = value; }} />
  {/if}

  {#if app.allowUnattested}<section class="card options" aria-labelledby="zip-heading">
    <div>
      <h3 id="zip-heading">Add Mod from ZIP file</h3>
      <p class="small muted">Choose mod release ZIPs not listed above.</p>
    </div>
    <label class="source-input">Mod ZIP files
      <input type="file" accept=".zip,application/zip" multiple disabled={busy || adding}
        onchange={(e) => { files = Array.from(e.currentTarget.files ?? []); preview = null; }} />
    </label>
  </section>{/if}

  <section class="card options" aria-labelledby="review-heading">
    <div><h3 id="review-heading">Review changes</h3><p class="small muted">Check the exact plan before anything is installed.</p></div>
    {#if selectedLocal.length}<p class="small muted">Local checkouts can only be tried until restart.</p>{/if}
    <div class="row">
      <button class="primary" onclick={prepare} disabled={busy || adding || !!app.busy || snapshotLoading || !!snapshotError}>Preview changes</button>
      {#if app.status?.installed}<button class="ghost" onclick={() => { app.screen = "overview"; }} disabled={busy || adding || !!app.busy}>Cancel</button>{/if}
    </div>
    {#if error}<p role="alert">{error}</p>{/if}
    {#if preview}
    {#if preview.downgrade}
      <p class="note warn" role="alert">Platform downgrade: {preview.downgrade.from} → {preview.downgrade.to}. Review the retained mods before installing.</p>
    {/if}
    <ModReview prepared={preview.prepared} localIds={selectedLocal} trustedIds={preview.trustedIds} />
    <p class="small muted">Installation uses the releases and ZIPs prepared for this preview.</p>
    <p class="small">Boot start: {preview.bootStart ? "keep armed on persistent install" : "off"}; temporary installs never arm boot start.</p>
    {#if preview.snapshot?.ram}<p role="alert">End the temporary install and preview again before installing persistently.</p>{/if}
    {#if !fitsRamInstall(preview.prepared.plan)}<p role="alert">This plan exceeds the RAM install size limit.</p>{/if}
    <div class="row">
      {#if !preview.localBuild}<button class:danger={!!preview.downgrade} onclick={() => apply(false)} disabled={busy || adding || !!app.busy || !!app.legacy?.running || !!preview.snapshot?.ram}>{preview.downgrade ? "Downgrade permanently" : "Install this plan"}</button>{/if}
      <button onclick={() => apply(true)} disabled={busy || adding || !!app.busy || !!app.legacy?.running || !fitsRamInstall(preview.prepared.plan)}>Try until restart</button>
    </div>

    {/if}
  </section>
</div>

<style>
  .install-page, .section { display: grid; gap: 18px; min-width: 0; }
  .intro, .options { gap: 14px; }
  .section-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
  .section-heading p, .options h3 + p { margin-top: 5px; }
  .source-input { display: grid; gap: 6px; min-width: 0; font-weight: 620; }
  input[type="file"] { width: 100%; min-width: 0; }
</style>
