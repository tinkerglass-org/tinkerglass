<script lang="ts">
  import { onMount } from "svelte";
  import { app, localModIds, localMods } from "#web/app.svelte.ts";
  import { modsCatalogDraft } from "#web/marketplace-draft.svelte.ts";
  import ModCatalog from "#web/components/ModCatalog.svelte";

  const locals = $derived(
    localMods.map(({ id, directory }) => ({
      id,
      directory,
      manifest: app.localBundle?.meta.mods.find((mod) => mod.manifest.id === id)
        ?.manifest,
    })),
  );

  // a rebuild while the page is open shows when the user comes back to it
  const loadLocalMods = (ifChanged = false) => {
    if (localModIds.length) void app.loadLiveBundle(ifChanged).catch(() => {});
  };
  onMount(() => loadLocalMods());
</script>

<svelte:head><title>tinkerglass — mods</title></svelte:head>
<svelte:window onfocus={() => loadLocalMods(true)} />

<section class="wrap stack page">
  <h1>Mods</h1>
  {#if localModIds.length && app.live.error}<div>
      <p role="alert">Local mod details: {app.live.error}</p>
      <button onclick={() => loadLocalMods()}>Retry</button>
    </div>{/if}
  <ModCatalog {locals} browseAllWhenDisconnected draft={modsCatalogDraft} />
</section>

<style>
  .page {
    padding-block: 32px 40px;
  }
</style>
