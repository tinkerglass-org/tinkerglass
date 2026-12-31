<script lang="ts">
  import { onMount } from "svelte";
  import { app } from "#web/app.svelte.ts";
  let dlg: HTMLDialogElement;
  let stop: HTMLButtonElement;
  onMount(() => {
    const question = app.hardwareQuestion!;
    const back = document.activeElement;
    dlg.showModal();
    stop.focus();
    return () => {
      question.answer(false);
      if (back instanceof HTMLElement) back.focus();
    };
  });
</script>

<dialog bind:this={dlg} class="card dialog" role="alertdialog" aria-labelledby="hardware-title"
  aria-describedby="hardware-body" oncancel={() => app.hardwareQuestion?.answer(false)}>
  <h2 id="hardware-title">Possible hardware problem</h2>
  <p id="hardware-body">{app.hardwareQuestion?.message}</p>
  <div class="row">
    <button class="primary" bind:this={stop} onclick={() => app.hardwareQuestion?.answer(false)}>Stop here</button>
    <button class="danger" onclick={() => app.hardwareQuestion?.answer(true)}>Continue installation</button>
  </div>
</dialog>

<style>
  p { white-space: pre-line; }
  dialog::backdrop { background: color-mix(in srgb, var(--bg) 60%, rgb(0 0 0 / 0.35)); backdrop-filter: blur(3px); }
  .dialog { margin: auto; width: min(560px, calc(100% - 32px)); max-height: calc(100dvh - 32px); overflow-y: auto; color: inherit; box-shadow: var(--shadow-lg); border-top: 5px solid var(--warn); padding: 26px; }
  .dialog[open] { display: grid; }
</style>
