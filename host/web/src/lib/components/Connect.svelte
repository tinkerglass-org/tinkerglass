<script lang="ts">
  // Start: connect the goggles. One button; the stages show while it works, and a second
  // click is asked for only when the browser needs a fresh permission for the ADB device.
  import { app, type ConnectStage } from "#web/app.svelte.ts";
  import { updates } from "#web/update.svelte.ts";
  import Icon from "./Icon.svelte";

  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const mobile = /iPhone|iPad|iPod|Android/.test(ua);
  const tap = mobile ? "tap" : "click";
  const stages: [ConnectStage, string][] = [
    ["usb", "Unlocking the goggles' USB access"],
    ["waiting", "Waiting for the goggles to reconnect"],
    ["reading", "Reading what's on the goggles"],
  ];
  const at = $derived(stages.findIndex(([k]) => k === app.stage));
  const connecting = $derived(app.screen === "connecting");
</script>

<div class="connect card">
  <div class="head">
    <span class="badge"><Icon name="goggles" size={30} /></span>
    <div class="stack tight">
      <span class="eyebrow">Get started</span>
      <h2>{app.needClick ? "One more click" : connecting ? "Connecting…" : "Connect your goggles"}</h2>
    </div>
  </div>

  {#if app.needClick}
    <p>The goggles restarted their USB connection in a new mode. {mobile ? "Tap" : "Click"} below and choose them in the list once more
      (they may show up under a different name).</p>
  {:else if connecting}
    <ol class="stages" aria-live="polite">
      {#each stages as [key, label], i (key)}
        <li class:done={i < at} class:now={i === at}>
          <span class="mark">{#if i < at}<Icon name="check" size={14} />{/if}</span>{label}
        </li>
      {/each}
    </ol>
  {:else}
    <ol class="how">
      <li>Switch the goggles on and wait for their menu.</li>
      <li>Plug them into this {mobile ? "phone" : "computer"} with a USB-C cable.</li>
      <li>{mobile ? "Tap" : "Click"} Connect and choose the goggles in the list.</li>
    </ol>
  {/if}

  <div class="row">
    {#if app.needClick}
      <button class="primary big" onclick={app.pickDevice} disabled={!!app.busy}><Icon name="plug" /> Choose the goggles</button>
    {:else}
      <button class="primary big" onclick={app.connect} disabled={!!app.busy}>
        <Icon name="plug" /> {connecting ? "Connecting…" : "Connect"}
      </button>
    {/if}
  </div>

  {#if updates.offline}<p class="small muted"><Icon name="check" size={14} /> Saved on this device: connecting and installing work without internet.</p>{/if}

  {#if !connecting}
    <div class="help">
      {#if !mobile}
        <details>
          <summary>Windows: the goggles don't show up in the list</summary>
          <p class="small">Install the WinUSB driver once: open <a href="https://zadig.akeo.ie">Zadig</a>, Options → List All Devices, choose the
            DJI interface (vendor 2CA3), WinUSB, Install Driver. Then reload this page.</p>
        </details>
      {/if}
      <details>
        <summary>What does connecting do?</summary>
        <p class="small">It turns on the goggles' developer access over USB (ADB), the way DJI's own tools do, and reads what is
          installed. Nothing on the goggles changes until you {tap} Install. A restart of the goggles turns the access off again.</p>
      </details>
    </div>
  {/if}

  {#if app.lines.length && (app.needClick || app.error)}
    <details><summary>Details</summary><pre class="log">{app.lines.join("\n")}</pre></details>
  {/if}
</div>

<style>
  .connect { max-width: 620px; margin-inline: auto; width: 100%; padding: 28px; gap: 18px; }
  .head { display: flex; gap: 16px; align-items: center; }
  .badge { display: inline-grid; place-items: center; width: 58px; height: 58px; border-radius: 16px; background: var(--accent-soft); color: var(--accent); flex: none; }
  .tight { gap: 4px; }
  .how { margin: 0; padding-left: 22px; display: grid; gap: 6px; color: var(--muted); }
  .how li::marker { color: var(--accent); font-weight: 700; }
  .stages { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; color: var(--muted); }
  .stages li { display: flex; gap: 12px; align-items: center; }
  .mark { width: 22px; height: 22px; border-radius: 50%; border: 2px solid var(--line-strong); display: inline-grid; place-items: center; flex: none; }
  .done { color: var(--ink); }
  .done .mark { background: var(--ok); border-color: var(--ok); color: var(--surface); }
  .now { color: var(--ink); font-weight: 620; }
  .now .mark { border-color: var(--accent); border-top-color: transparent; animation: spin 0.9s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .help { display: grid; gap: 4px; border-top: 1px solid var(--line); padding-top: 12px; }
  .help p { padding: 6px 0 4px; }
  @media (max-width: 600px) { .connect { padding: 20px; } .connect .big { width: 100%; } }
</style>
