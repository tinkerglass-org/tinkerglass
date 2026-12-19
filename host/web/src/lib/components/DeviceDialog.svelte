<script lang="ts">
  // The explicit "yes" for a device whose handshake names no goggles we know, before ADB is
  // enabled over DUML. Apart from the firmware question: a tested version says nothing about the model.
  import { app } from "#web/app.svelte.ts";
  import { platformName } from "#core/contract.ts";
  import Icon from "./Icon.svelte";
  const q = $derived(app.deviceQuestion!);
</script>

<div class="scrim" role="presentation">
  <div class="card dialog" role="alertdialog" aria-labelledby="dev-title" aria-describedby="dev-body" aria-modal="true">
    <span class="ico"><Icon name="alert" size={28} /></span>
    <h2 id="dev-title">This device is not recognized</h2>
    <div id="dev-body" class="stack tight">
      <p>
        {#if q.id.raw}It identifies itself as <strong>{q.id.raw}</strong>, which is not a model tinkerglass knows.{:else}It did not say which model it is.{/if}
        If you continue, it is treated as <strong>{platformName(q.id.assumedPlatform)}</strong> and gets the command that turns on
        developer access there. On another device nobody has tested what that does.
      </p>
      <p><strong>The safe choice:</strong> stop here and check that you picked your goggles, not a drone or a controller.</p>
      <p class="small muted">So far only the device's identity was read; nothing was changed.</p>
    </div>
    <div class="row">
      <button class="primary" onclick={() => app.answerDevice(false)}>Stop here</button>
      <button class="danger" onclick={() => app.answerDevice(true)}>Continue anyway</button>
    </div>
  </div>
</div>

<style>
  .scrim { position: fixed; inset: 0; background: color-mix(in srgb, var(--bg) 60%, rgb(0 0 0 / 0.35)); backdrop-filter: blur(3px); display: grid; padding: 16px; z-index: 20; overflow-y: auto; }
  /* auto margins centre it and, unlike place-items, never push its top off a short screen */
  .dialog { margin: auto; max-width: 560px; box-shadow: var(--shadow-lg); border-top: 5px solid var(--warn); padding: 26px; }
  .tight { gap: 8px; }
  .ico { display: inline-grid; place-items: center; width: 52px; height: 52px; border-radius: 14px; background: var(--warn-soft); color: var(--warn); }
</style>
