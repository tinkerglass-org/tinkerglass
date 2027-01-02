<script lang="ts">
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { appHref } from "#web/app-route.ts";
  import { app } from "#web/app.svelte.ts";
  import ErrorNote from "#web/components/ErrorNote.svelte";
  import Icon from "#web/components/Icon.svelte";
  import { WRITE_UNKNOWN } from "#web/app.svelte.ts";
  import FirmwareDialog from "#web/components/FirmwareDialog.svelte";
  import Install from "#web/components/Install.svelte";
  import MarketplaceInstall from "#web/components/MarketplaceInstall.svelte";

  // opened from "My goggles", with a link or with the browser's Back
  if (app.screen === "overview" && app.status?.installed && !app.outdated && !app.occupied)
    app.screen = app.status.mods?.some((mod) => mod.kind !== "core") ? "marketplace" : "install";

  const blockedPress = (e: PointerEvent) => {
    if (app.busy && e.target instanceof Element && e.target.closest("button:disabled, input:disabled")) app.nudges++;
  };

  $effect(() => {
    if (app.screen !== "install" && app.screen !== "marketplace") {
      void goto(appHref(), { replaceState: true });
    }
  });
</script>

<svelte:head><title>tinkerglass — install mods</title></svelte:head>

<svelte:document onpointerdowncapture={blockedPress} />

<section class="wrap stack doc-page">
  {#if app.writeUnknown}
    <ErrorNote title="The goggles may still be writing" text={WRITE_UNKNOWN}>
      <div class="row"><button class="small" onclick={() => void app.checkWrite()}><Icon name="refresh" size={16} /> Check status</button></div>
      {#if app.writeCheckError}<p role="alert" style="color: var(--bad)">{app.writeCheckError}</p>{/if}
    </ErrorNote>
  {/if}
  {#if app.error && app.screen !== "marketplace"}
    <ErrorNote text={app.error} report ondismiss={() => { app.error = null; }} />
  {/if}

  {#if app.screen === "marketplace"}
    <MarketplaceInstall />
  {:else if app.screen === "install"}
    <Install />
  {/if}
</section>

{#if app.fwQuestion}<FirmwareDialog />{/if}
