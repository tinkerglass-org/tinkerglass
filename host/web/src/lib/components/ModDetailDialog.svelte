<script lang="ts">
  // A mod's details over the catalogue: the page under it (the installer's choices, the filters)
  // stays as it is. A new tab (middle or Ctrl click on the name) still opens the mod's own page.
  import { onMount, untrack } from "svelte";
  import type { ModDetailsTarget } from "#web/mod-details.ts";
  import ModDetail from "./ModDetail.svelte";
  import Icon from "./Icon.svelte";

  let { target, onclose }: { target: ModDetailsTarget; onclose: () => void } = $props();
  // another release chosen in the dialog replaces what it shows
  let shown = $state<ModDetailsTarget>(untrack(() => target));
  let dialog: HTMLDialogElement;

  onMount(() => dialog.showModal());
</script>

<!-- a click on the backdrop lands on the dialog element itself, not on its content -->
<dialog bind:this={dialog} aria-label="Mod details" onclose={onclose}
  onclick={(e) => { if (e.target === dialog) dialog.close(); }}>
  <div class="bar">
    <button class="close" aria-label="Close" onclick={() => dialog.close()}><Icon name="close" size={18} /></button>
  </div>
  <ModDetail target={shown} ontarget={(next) => { shown = next; }} />
</dialog>

<style>
  dialog {
    width: min(880px, calc(100vw - 32px));
    max-height: calc(100dvh - 32px);
    padding: 0 20px 24px;
    border: none;
    border-radius: 16px;
    background: var(--bg);
    color: inherit;
    box-shadow: var(--shadow-lg);
  }
  dialog::backdrop {
    background: color-mix(in srgb, var(--bg) 60%, rgb(0 0 0 / 0.35));
    backdrop-filter: blur(3px);
  }
  .bar {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    justify-content: flex-end;
    padding-block: 12px 4px;
    background: var(--bg);
  }
  .close { display: inline-grid; place-items: center; padding: 6px; }
</style>
