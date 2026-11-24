<script lang="ts">
  // Installed: what runs, start at power-on, the mods with their settings; logs and the rest
  // (pause, developer, uninstall) one tab away.
  import { app } from "#web/app.svelte.ts";
  import BootStart from "./BootStart.svelte";
  import Developer from "./Developer.svelte";
  import Icon from "./Icon.svelte";
  import Logs from "./Logs.svelte";
  import ModCard from "./ModCard.svelte";
  import Working from "./Working.svelte";

  const s = $derived(app.status);
  const phase = $derived(
    !s?.session.running ? (s?.disabled ? "paused" : "stopped") : app.running ? "running" : "starting",
  );
  const installedMods = $derived(
    (s?.mods ?? []).filter((m) => m.kind !== "core").map((m) => ({
      ...m, manifest: app.bundle?.meta.mods.find((b) => b.manifest.id === m.id)?.manifest,
    })),
  );
  // #logs / #more open that tab (links, screenshots)
  const hash = typeof location !== "undefined" ? location.hash.slice(1) : "";
  let tab = $state<"mods" | "logs" | "more">(hash === "logs" || hash === "more" ? hash : "mods");
  let confirmRemove = $state(false);
  const fwOk = $derived(app.fw?.status === "supported");

  const without = (id: string) => app.install(installedMods.map((m) => m.id).filter((x) => x !== id), { ram: false });
  const update = () => app.install(app.selection(), { ram: false });
  // a crash notice can be dismissed; it comes back only for a different crash
  const dismissedKey = "tg.crash.dismissed";
  let dismissed = $state((() => { try { return localStorage.getItem(dismissedKey); } catch { return null; } })());
  const dismissCrash = () => { dismissed = s?.last_crash ?? null; try { localStorage.setItem(dismissedKey, dismissed ?? ""); } catch { /* private window */ } };
  const titles = { running: "Mods are running", starting: "Mods are starting", paused: "Mods are paused", stopped: "Mods are stopped" };
</script>

<div class="stack">
  <div class="card status {phase}">
    <div class="row between">
      <div class="lead">
        <span class="state"><span class="dot" class:live={phase === "running"}></span></span>
        <div class="stack tight">
          <h2>{titles[phase]}</h2>
          <p class="muted">
            {#if phase === "running" && app.finalCheck}Find them in the goggles' menu. A last check runs for about 30 s; if the mods fail it, the previous version comes back by itself.
            {:else if phase === "running"}Find them in the goggles' menu{s?.ram ? " until the goggles restart (this is a try)" : app.bootState === "on" ? ", now and after every power-on" : " until you switch the goggles off"}.
            {:else if phase === "starting"}The goggles' menu is restarting with the mods.
            {:else if phase === "paused"}The kill switch is on: no mods start, not even at power-on.
            {:else}The goggles show their normal menu. Start the mods to use them.{/if}
          </p>
        </div>
      </div>
      <div class="row acts">
        {#if phase === "paused"}
          <button class="primary" onclick={() => app.safeMode(false)} disabled={!!app.busy}><Icon name="play" size={18} /> Resume mods</button>
        {:else if phase === "stopped"}
          <button class="primary" onclick={app.restart} disabled={!!app.busy}><Icon name="play" size={18} /> Start mods</button>
        {:else}
          <button onclick={app.restart} disabled={!!app.busy}><Icon name="refresh" size={18} /> Restart</button>
          <button onclick={app.stop} disabled={!!app.busy}><Icon name="stop" size={18} /> Stop</button>
        {/if}
      </div>
    </div>
    {#if app.finalCheck && app.progress}<Working slim />{/if}
    <div class="chips">
      <span class="chip" class:warn={!fwOk}><Icon name={fwOk ? "check" : "alert"} size={15} /> Firmware {app.fw?.version ?? "unknown"}{fwOk ? "" : " · untested"}</span>
      <span class="chip"><Icon name="chip" size={15} /> tinkerglass {s?.version ?? ""}{s?.ram ? " · try" : ""}</span>
    </div>
    <BootStart />
  </div>

  {#if app.progress && app.op && (app.op.kind === "restart" || app.op.kind === "save")}<Working compact />{/if}

  {#if s?.last_crash && s.last_crash !== dismissed && !app.running && !app.busy}
    <div class="note bad">
      <Icon name="alert" />
      <strong>The mods stopped after a crash.</strong>
      <span class="small mono">{s.last_crash}</span>
      {#if app.suspect && !app.suspect.startsWith("core") && app.suspect !== "loader"}
        <div class="row">
          <span>Most likely cause: <strong>{app.suspect}</strong>.</span>
          <button onclick={() => without(app.suspect!)} disabled={!!app.busy}>Reinstall without it</button>
        </div>
      {/if}
      <div><button class="ghost" onclick={dismissCrash}>Dismiss</button></div>
    </div>
  {/if}

  {#if app.updateAvailable}
    <div class="note info upd">
      <Icon name="sparkle" />
      <strong>Update available: {s?.version} → {app.bundle?.meta.version}</strong>
      <span>Your settings{app.bootState === "on" ? " and start at power-on" : ""} stay as they are.</span>
      <div><button class="primary" onclick={update} disabled={!!app.busy}><Icon name="download" size={18} /> Update</button></div>
    </div>
  {/if}

  <div class="tabs" role="tablist">
    <button role="tab" aria-selected={tab === "mods"} class:active={tab === "mods"} onclick={() => (tab = "mods")}><Icon name="puzzle" size={17} /> Mods</button>
    <button role="tab" aria-selected={tab === "logs"} class:active={tab === "logs"} onclick={() => (tab = "logs")}><Icon name="log" size={17} /> Logs</button>
    <button role="tab" aria-selected={tab === "more"} class:active={tab === "more"} onclick={() => (tab = "more")}><Icon name="settings" size={17} /> More</button>
  </div>

  {#if tab === "mods"}
    <div class="grid">
      {#each installedMods as m (m.id)}
        <ModCard id={m.id} version={m.version} manifest={m.manifest} />
      {:else}
        <div class="card empty">
          <span class="ico"><Icon name="puzzle" size={24} /></span>
          <h3>No mods yet</h3>
          <p class="muted">Only the core services are installed. Add a mod to see it here.</p>
        </div>
      {/each}
    </div>
    <div><button onclick={() => (app.screen = "install")} disabled={!!app.busy}><Icon name="puzzle" size={18} /> Add or remove mods</button></div>
  {:else if tab === "logs"}
    <Logs />
  {:else}
    <div class="stack">
      <div class="card">
        <div class="row between">
          <div class="stack tight">
            <h3>Pause all mods</h3>
            <p class="muted small">Stops the mods and keeps them from starting, also at power-on, until you resume.</p>
          </div>
          <button onclick={() => app.safeMode(!s?.disabled)} disabled={!!app.busy}><Icon name={s?.disabled ? "play" : "pause"} size={18} /> {s?.disabled ? "Resume mods" : "Pause mods"}</button>
        </div>
      </div>
      <div class="card">
        <div class="row between">
          <div class="stack tight">
            <h3>Developer mode</h3>
            <p class="muted small">A root terminal, the goggles' screen with remote buttons, raw status, experimental mods.</p>
          </div>
          <label class="switch"><input type="checkbox" role="switch" checked={app.devMode} onchange={(e) => app.setDevMode(e.currentTarget.checked)} /> <span class="small">{app.devMode ? "On" : "Off"}</span></label>
        </div>
      </div>
      {#if app.devMode}<Developer />{/if}
      <div class="card danger-zone">
        <h3>Uninstall</h3>
        <p class="muted small">Removes tinkerglass from the goggles and brings back their normal menu. Settings and pictures stay unless you remove them too.</p>
        {#if !confirmRemove}
          <div><button class="danger" onclick={() => (confirmRemove = true)} disabled={!!app.busy}><Icon name="trash" size={18} /> Uninstall…</button></div>
        {:else}
          <div class="row">
            <button class="danger" onclick={() => app.remove(false)} disabled={!!app.busy}>Uninstall, keep settings</button>
            <button class="danger" onclick={() => app.remove(true)} disabled={!!app.busy}>Uninstall and remove settings</button>
            <button class="ghost" onclick={() => (confirmRemove = false)}>Cancel</button>
          </div>
        {/if}
      </div>
      <div><button class="ghost" onclick={app.disconnect} disabled={!!app.busy}><Icon name="unlink" size={18} /> Disconnect</button></div>
    </div>
  {/if}
</div>

<style>
  /* the phase's colour: a stripe on the left and a wash from the top left corner */
  .status { --tone: var(--line-strong); padding: 24px 24px 24px 29px; gap: 18px; position: relative; overflow: hidden; box-shadow: var(--shadow-lg);
    background: radial-gradient(120% 140% at 0% 0%, color-mix(in srgb, var(--tone) 13%, transparent), transparent 55%), var(--surface); }
  .status::before { content: ""; position: absolute; inset: 0 auto 0 0; width: 5px; background: var(--tone); }
  .status.running { --tone: var(--ok); border-color: color-mix(in srgb, var(--ok) 30%, var(--line)); }
  .status.starting { --tone: var(--accent); border-color: color-mix(in srgb, var(--accent) 30%, var(--line)); }
  .status.starting::before { background: var(--grad); }
  .status.paused { --tone: var(--warn); border-color: color-mix(in srgb, var(--warn) 30%, var(--line)); }
  .lead { display: flex; gap: 16px; align-items: center; min-width: 0; flex: 1 1 320px; }
  .state { display: inline-grid; place-items: center; width: 48px; height: 48px; border-radius: 50%; flex: none; background: var(--surface-2); color: var(--muted); }
  .running .state { background: var(--ok-soft); color: var(--ok); box-shadow: 0 0 0 6px color-mix(in srgb, var(--ok) 10%, transparent), 0 0 24px color-mix(in srgb, var(--ok) 30%, transparent); }
  .starting .state { background: var(--accent-soft); color: var(--accent); }
  .paused .state { background: var(--warn-soft); color: var(--warn); }
  .state .dot { width: 14px; height: 14px; }
  .starting .dot { animation: blink 1.2s ease-in-out infinite; }
  @keyframes blink { 50% { opacity: 0.35; } }
  .tight { gap: 4px; }
  .acts { gap: 8px; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; }
  .chip { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 999px; font-size: 13px; font-weight: 600; background: var(--surface-2); color: var(--muted); }
  .chip.warn { background: var(--warn-soft); color: var(--warn); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr)); gap: 16px; }
  /* a long word (a command-line flag) must not widen a card past its column */
  .grid > :global(*) { min-width: 0; }
  .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin-top: 8px; overflow-x: auto; }
  .tabs button { background: none; border: none; border-radius: 10px 10px 0 0; padding: 12px 16px; color: var(--muted); min-height: 46px; position: relative; }
  .tabs button::after { content: ""; position: absolute; inset: auto 8px -1px; height: 3px; border-radius: 3px 3px 0 0; background: var(--grad); transform: scaleX(0); transition: transform 0.2s; }
  .tabs button:hover:not(:disabled) { color: var(--ink); background: color-mix(in srgb, var(--accent-soft) 60%, transparent); }
  .tabs button.active { color: var(--accent); }
  .tabs button.active::after { transform: scaleX(1); }
  .empty { justify-items: center; text-align: center; padding: 32px; }
  .empty .ico { display: inline-grid; place-items: center; width: 48px; height: 48px; border-radius: 14px; background: var(--surface-2); color: var(--muted); }
  .danger-zone { border-color: color-mix(in srgb, var(--bad) 35%, var(--line)); }
  @media (max-width: 600px) {
    .state { width: 36px; height: 36px; }
    .lead { gap: 12px; align-items: flex-start; }
    .acts { width: 100%; }
    .acts button { flex: 1; }
    .status { padding: 18px 18px 18px 23px; }
  }
</style>
