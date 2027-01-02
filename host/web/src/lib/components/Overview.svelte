<script lang="ts">
  // "My goggles": what runs, start at power-on, the installed mods with their settings, the logs and the rest
  // (developer, uninstall). Which mods are installed is chosen on the Mods page. No pause switch: Stop plus start at power-on off does the
  // same.
  import { onMount } from "svelte";
  import { beforeNavigate, goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { app } from "#web/app.svelte.ts";
  import { APP_ROUTE, APP_TABS, appHref, appView } from "#web/app-route.ts";
  import ApplyWithout from "./ApplyWithout.svelte";
  import BootStart from "./BootStart.svelte";
  import Developer from "./Developer.svelte";
  import Power from "./Power.svelte";
  import SectionTitle from "./SectionTitle.svelte";
  import SettingRow from "./SettingRow.svelte";
  import Icon from "./Icon.svelte";
  import ModIcon from "./ModIcon.svelte";
  import Logs from "./Logs.svelte";
  import SystemStats from "./SystemStats.svelte";
  import Clock from "./Clock.svelte";
  import Battery from "./Battery.svelte";
  import NetworkSettings from "./NetworkSettings.svelte";
  import { NETWORK_ID } from "#core/network-settings.ts";
  import ModCard from "./ModCard.svelte";
  import Working from "./Working.svelte";
  import ErrorNote from "./ErrorNote.svelte";
  import type { Manifest } from "#core/mod/manifest.ts";
  import { readInstalledMods, type InstalledMods } from "#core/mod/installed.ts";
  import { formatKb, sdCard, type SystemInfo } from "#core/sysinfo.ts";
  import { IS_DEV } from "#web/site.ts";

  const s = $derived(app.status);
  const installedDir = $derived(app.status?.dir);
  let marketplace = $state<InstalledMods | null>(null);
  let marketplaceError = $state("");
  $effect(() => {
    const g = app.g, dir = installedDir;
    marketplace = null;
    marketplaceError = "";
    if (!g || !dir) return;
    let active = true;
    const read = readInstalledMods(g);
    read.then((snapshot) => { if (active) marketplace = snapshot; },
      (error) => { if (active) marketplaceError = error instanceof Error ? error.message : String(error); });
    return () => { active = false; };
  });
  // lost: the page has no connection (what `s` says is the last sighting); the goggles keep going
  const phase = $derived(
    app.lost ? "lost" : !s?.session.running ? "stopped" : app.running ? "running" : "starting",
  );
  const installedMods = $derived(
    (s?.mods ?? []).filter((m) => m.kind !== "core").map((m) => ({
      ...m, manifest: marketplace?.mods.find((item) => item.id === m.id)?.release?.manifest ??
        marketplace?.mods.find((item) => item.id === m.id)?.local?.meta.manifest ??
        app.bundle?.meta.mods.find((b) => b.manifest.id === m.id)?.manifest,
    })).sort((a, b) => (a.manifest?.name ?? a.id).localeCompare(b.manifest?.name ?? b.id)),
  );
  // the address names what is open: /app (the first mod), /app/<tab> or /app/mod/<id>. The links #logs, #more and
  // #mod-<ID> from before are sent on to these.
  type View = "mods" | "logs" | "system" | "network" | "developer" | "info";
  const open = $derived(appView(page.params.path));
  const view = $derived<View>(open.tab ?? "mods");
  const selectedId = $derived(open.mod && installedMods.some((m) => m.id === open.mod) ? open.mod : installedMods[0]?.id ?? null);
  const modHref = (id: string) => appHref(`mod/${encodeURIComponent(id)}`);
  onMount(() => {
    const hash = location.hash.slice(1);
    const to = hash === "more" ? "system" : hash.startsWith("mod-") ? `mod/${hash.slice(4)}` : (APP_TABS as readonly string[]).includes(hash) ? hash : "";
    if (to && !page.params.path) void goto(appHref(to as Parameters<typeof appHref>[0]), { replaceState: true });
  });
  let dirtyMods = $state<Record<string, boolean>>({});
  const hasNetwork = $derived(!!s?.mods?.some((m) => m.id === NETWORK_ID));
  const PLACES = $derived(([
    ["info", "info", "Info"], ["logs", "log", "Logs"], ["system", "chip", "System"], ["network", "wifi", "Network"], ["developer", "terminal", "Developer"],
  ] as const).filter(([entry]) => entry !== "network" || hasNetwork));
  $effect(() => { if (open.tab === "network" && s?.mods && !hasNetwork) void goto(appHref("system"), { replaceState: true }); });
  let confirmRemove = $state(false);
  // Restart is below the mods' list, on a phone a screen away from its progress
  let opBox = $state<HTMLElement>();
  $effect(() => { if (app.op?.kind === "restart") opBox?.scrollIntoView({ block: "nearest", behavior: "smooth" }); });
  const fwOk = $derived(app.fw?.status === "supported");

  // the page itself sets the screen: before that, leaving can still be cancelled
  const openMods = () => void goto(resolve("/app/install"));
  beforeNavigate((nav) => {
    if (!nav.willUnload && nav.to?.route.id === APP_ROUTE) return;
    const unsaved = installedMods.filter((m) => dirtyMods[m.id]).map((m) => m.manifest?.name ?? m.id);
    if (!unsaved.length) return;
    // closing or reloading: the browser asks, in its own words
    if (nav.type === "leave" || !confirm(`Leave without saving? Your changes to the settings of ${unsaved.join(", ")} will be lost.`)) nav.cancel();
  });
  // tinkerglass' own modules cannot be left out; the error of a failed install offers it already
  const suspect = $derived(app.suspect && !app.suspect.startsWith("core") && app.suspect !== "loader"
    ? { id: app.suspect, name: installedMods.find((m) => m.id === app.suspect)?.manifest?.name ?? app.suspect } : null);
  const offered = $derived(!!app.error && !!suspect && app.failed?.suspect?.id === suspect.id);
  // a full install of the installed mods (a new version, switched as a whole: no half-updated mix)
  const update = () => void app.install(app.update?.selection ?? app.selection());
  const upd = $derived(app.update);
  const down = $derived(upd ? null : app.downgrade);
  const downgrade = () => {
    if (installedMods.length) openMods();
    else void app.install(app.downgrade?.selection ?? app.selection(), { downgrade: true });
  };
  // a crash notice can be dismissed; it comes back only for a different crash
  const dismissedKey = "tg.crash.dismissed";
  let dismissed = $state((() => { try { return localStorage.getItem(dismissedKey); } catch { return null; } })());
  const dismissCrash = () => { dismissed = s?.last_crash ?? null; try { localStorage.setItem(dismissedKey, dismissed ?? ""); } catch { /* private window */ } };
  // memory and storage (Info), the SD card's free space (here); read again with every status
  let info = $state<SystemInfo | null>(null);
  $effect(() => {
    void app.status;
    const g = app.g;
    if (!g) { info = null; return; }
    let live = true;
    g.systemInfo(app.backend.ownPaths).then((i) => { if (live) info = i; }, () => {});
    return () => { live = false; };
  });
  const sd = $derived(info ? sdCard(info.disks) : null);
  const titles = { running: "tinkerglass is running", starting: "tinkerglass is starting", stopped: "tinkerglass is stopped", lost: "Lost the goggles" };
</script>

<div class="stack">
  {#snippet fact(text: string, warn = false, title?: string)}
    <span class:warn {title}>{#if warn}<Icon name="alert" size={15} />{/if}{text}</span>
  {/snippet}
  <section class="card status {phase}" aria-label="Goggles status">
    <div class="lead">
      <span class="state"><span class="dot"></span></span>
      <div>
        <h2 aria-live="polite">{titles[phase]}</h2>
        <p class="facts">
          {#if s?.version}{@render fact(`v${s.version.split("-")[0]}`, false, `tinkerglass ${s.version}, firmware ${app.fw?.version ?? "unknown"}`)}{/if}
          <span title={app.link ? "Connected over the control link: the RPC of core.link" : "Connected over ADB: the control link is not running"}>
            <Icon name="plug" size={15} />{app.link ? "core.link" : "ADB"}</span>
          {#if s?.battery}
            <Battery soc={s.battery.soc} charging={s.battery.charging} celsius={s.battery.temp_c10 / 10} />
            <span title="The goggles' own temperature, as the battery measures it"><Icon name="thermometer" size={15} />{(s.battery.temp_c10 / 10).toFixed(1)} °C</span>
          {/if}
          {#if sd}
            {@const low = sd.freeKb < sd.totalKb * 0.05}
            {@render fact(`SD card ${low ? "almost full, " : ""}${formatKb(sd.freeKb)} free`, low, `${formatKb(sd.freeKb)} free of ${formatKb(sd.totalKb)}`)}
          {/if}
          {#if app.usbStock}<span class="warn" title="Programs on the PC (PC Display, Screen Cast) need the tinkerglass USB mode. A power-on start enters it by itself; this does it now, until the goggles restart."><Icon name="alert" size={15} />DJI USB mode
            <button class="link" onclick={app.switchUsb} disabled={!!app.busy}>Switch for PC apps</button></span>{/if}
        </p>
        {#if phase === "lost"}<p class="more">Check the cable and that they are on. This page finds them again by itself. If you switched them off and on, use Reconnect.</p>
        {:else if phase === "starting"}<p class="more">The goggles' menu is restarting. Its screen goes dark for a moment.</p>{/if}
      </div>
    </div>
    <div class="actions">
      {#if phase === "lost"}
        <button class="primary" onclick={app.reconnect} disabled={!!app.busy}>Reconnect</button>
      {:else if phase === "stopped"}
        <button class="primary" onclick={app.start} disabled={!!app.busy}><Icon name="play" size={16} /> Start</button>
      {:else}
        <button onclick={app.stop} disabled={!!app.busy}><Icon name="stop" size={16} /> Stop</button>
      {/if}
      <button onclick={app.disconnect} disabled={!!app.busy}
        title="{app.lost ? "No answer right now" : app.link ? "Connected over the control link" : "Connected over ADB"}. Lets go of USB so other programs can use the goggles. Nothing on them changes."><Icon name="unlink" size={16} /> Disconnect</button>
    </div>
    {#if app.finalCheck && app.progress}<div class="full"><Working slim /></div>{/if}
    <div class="full"><BootStart /></div>
  </section>

  {#if app.linkBusy}
    <div class="note warn"><Icon name="alert" />
      <strong>Something else is using the goggles too</strong>
      <span>Another tab, browser window or program (the desktop app, PC Display, a tg command) holds the USB control link, so this page uses ADB. Close the other one, then reconnect.</span>
      <div class="row"><button onclick={app.reconnect} disabled={!!app.busy}>Reconnect</button></div>
    </div>
  {/if}
  {#if app.usbRestart}
    <div class="note warn"><Icon name="alert" />
      <strong>Restart the goggles once</strong>
      <span>The last update changed how they use USB. PC apps work again after you switch the goggles off and on.</span>
    </div>
  {/if}

  {#if app.progress && app.op && ["start", "restart", "save"].includes(app.op.kind)}<div class="op" bind:this={opBox}><Working compact /></div>{/if}

  {#if s?.last_crash && s.last_crash !== dismissed && !app.running && !app.busy}
    <div class="note bad" role="alert" title={s.last_crash}><Icon name="alert" />
      <strong>tinkerglass stopped after a crash</strong>
      <span>{suspect ? `Most likely cause: ${suspect.name}. ` : ""}The goggles show their normal menu.</span>
      <div class="row">
        {#if suspect && !offered}<ApplyWithout mod={suspect} />{/if}
        <a class="btn" href={appHref("logs")}>See the log</a>
        <button type="button" class="ghost" onclick={dismissCrash}>Dismiss</button>
      </div>
    </div>
  {/if}

  {#if upd && installedMods.length}
    <div class="note info">
      <Icon name="sparkle" />
      <span><strong>Update available{upd.from !== upd.to ? `: ${upd.from} → ${upd.to}` : ""}.</strong>
        <button class="link" onclick={() => openMods()} disabled={!!app.busy}>Review it in Mods</button></span>
      {#if upd.gone.length}<span>Not in this version any more{IS_DEV ? "" : ", so the update removes it"}: <strong>{upd.gone.join(", ")}</strong>.</span>{/if}
    </div>
  {:else if upd}
    <div class="note info upd">
      <Icon name="sparkle" />
      <strong>Update available{upd.from !== upd.to ? `: ${upd.from} → ${upd.to}` : ""}</strong>
      {#if upd.changed.length || upd.core}
        <ul class="small">
          {#each upd.changed as c (c.id)}<li>{c.name} {c.from} → {c.to}</li>{/each}
          {#if upd.core}<li>tinkerglass' core</li>{/if}
        </ul>
      {/if}
      {#if upd.gone.length}<span>Not in this version any more{IS_DEV ? "" : ", so the update removes it"}: <strong>{upd.gone.join(", ")}</strong>.</span>{/if}
      <span>Everything is installed anew, as one piece. Your settings{app.bootState === "on" ? " and start at power-on" : ""} stay as they are.</span>
      <div class="row"><button class="primary" onclick={update} disabled={!!app.busy}><Icon name="download" size={18} /> Update</button></div>
    </div>
  {/if}

  {#if down}
    <div class="note warn down">
      <Icon name="alert" />
      <strong>This site has an older version: {down.from} → {down.to}</strong>
      {#if down.changed.length || down.core}
        <ul class="small">
          {#each down.changed as c (c.id)}<li>{c.name} {c.from} → {c.to}</li>{/each}
          {#if down.core}<li>tinkerglass' core</li>{/if}
        </ul>
      {/if}
      {#if down.gone.length}<span>Not in this version: <strong>{down.gone.join(", ")}</strong>. It is left out; its settings stay on the goggles.</span>{/if}
      <span>Developer mode only. Installed like an update (a new version directory, checked and switched as a whole). A downgrade that fails its health check is rolled back to the installed version. Newer settings that the older version does not know are ignored.</span>
      <div class="row">
        {#if installedMods.length}
          <button class="danger" onclick={downgrade} disabled={!!app.busy}><Icon name="download" size={18} /> Review downgrade</button>
        {:else}
          <button class="danger" onclick={downgrade} disabled={!!app.busy}><Icon name="download" size={18} /> Downgrade permanently</button>
        {/if}
      </div>
    </div>
  {/if}

  {#if marketplaceError}<p class="small" role="alert">Installed mod metadata: {marketplaceError}</p>{/if}
  <div class="mods-layout">
    <div class="mods-rail">
      <!-- the list of the rail, on a phone -->
      <nav class="phone-nav" aria-label="My goggles">
        {#if installedMods.length}
          <select aria-label="Mod" value={view === "mods" ? selectedId ?? "" : ""}
            onchange={(e) => void goto(modHref(e.currentTarget.value))}>
            {#if view !== "mods"}<option value="" disabled>Choose a mod</option>{/if}
            {#each installedMods as m (m.id)}
              <option value={m.id}>{m.manifest?.name ?? m.id}{marketplace?.mods.find((item) => item.id === m.id)?.incompatible ? " (incompatible)" : ""}{dirtyMods[m.id] ? " (unsaved changes)" : ""}</option>
            {/each}
          </select>
        {/if}
        {#each PLACES as [entry, icon, label] (entry)}
          <a href={appHref(entry)} aria-current={view === entry ? "page" : undefined}>{label}</a>
        {/each}
      </nav>
      <nav class="rail" aria-label="My goggles">
        {#each installedMods as m (m.id)}
          {@const active = view === "mods" && m.id === selectedId}
          <a href={modHref(m.id)} aria-current={active ? "page" : undefined}>
            <ModIcon manifest={m.manifest} source={marketplace ?? app.bundle} size={18} />
            <span class="mod-name">{m.manifest?.name ?? m.id}</span>
            {#if marketplace?.mods.find((item) => item.id === m.id)?.incompatible}<span class="small muted">incompatible</span>{/if}
            {#if dirtyMods[m.id]}<span class="unsaved-dot" role="img" title="Changes not saved" aria-label="Changes not saved"></span>{/if}
          </a>
        {/each}
        {#if installedMods.length}<hr />{/if}
        {#each PLACES as [entry, icon, label] (entry)}
          <a href={appHref(entry)} aria-current={view === entry ? "page" : undefined}>
            <Icon name={icon} size={18} /><span class="mod-name">{label}</span></a>
        {/each}
      </nav>
    </div>
    <div class="mods-detail">
      <!-- the settings stay mounted behind the other tabs: what is not saved yet stays -->
      {#each installedMods as m (m.id)}
        {@const active = view === "mods" && m.id === selectedId}
        <div class="mods-pane" class:hidden={!active}>
          <ModCard id={m.id} version={m.version} manifest={m.manifest} snapshot={marketplace} {active} detailsHref={resolve("/mod/installed/[id]", { id: m.id })}
            ondirty={(d) => { if (!!dirtyMods[m.id] !== d) dirtyMods[m.id] = d; }} />
        </div>
      {/each}
      {#if view === "logs"}
        <Logs />
      {:else if view === "system"}
        <section class="card tab-card" aria-labelledby="tab-title">
          <header><h2 id="tab-title">System</h2><p class="muted">For the whole of tinkerglass, not one mod</p></header>
          <SectionTitle>tinkerglass</SectionTitle>
          <SettingRow title="Session" description="Stop or start tinkerglass, or restart it if a mod misbehaves. Applying changes already restarts it for you. The goggles' screen goes dark for a moment.">
            <button onclick={app.restart} disabled={!!app.busy || phase === "stopped" || phase === "lost"}><Icon name="refresh" size={16} /> Restart</button>
            {#if phase === "stopped"}
              <button onclick={app.start} disabled={!!app.busy}><Icon name="play" size={16} /> Start</button>
            {:else}
              <button onclick={app.stop} disabled={!!app.busy || phase === "lost"}><Icon name="stop" size={16} /> Stop</button>
            {/if}
          </SettingRow>
          <SettingRow title="Uninstall" description="Removes it with all its mods and brings back the goggles' normal menu.">
            {#if !confirmRemove}<button class="danger" onclick={() => (confirmRemove = true)} disabled={!!app.busy}><Icon name="trash" size={16} /> Uninstall…</button>{/if}
          </SettingRow>
          {#if confirmRemove}
            <div class="note bad" role="alert">
              <span><strong>Remove tinkerglass from your goggles?</strong> Keep the settings if you may install it again. Removing them can't be undone.</span>
              <div class="row">
                <button class="danger" onclick={() => app.remove(false)} disabled={!!app.busy}>Uninstall, keep settings</button>
                <button class="danger" onclick={() => app.remove(true)} disabled={!!app.busy}>Uninstall and remove settings</button>
                <button class="ghost" onclick={() => (confirmRemove = false)}>Cancel</button>
              </div>
            </div>
          {/if}
          <SectionTitle>Goggles</SectionTitle>
          <Power />
          <Clock />
        </section>
      {:else if view === "network"}
        <NetworkSettings />
      {:else if view === "developer"}
        <section class="card tab-card" aria-labelledby="tab-title">
          <header class="with-action">
            <div><h2 id="tab-title">Developer</h2><p class="muted">Tools for people who make mods: a root terminal, the goggles' screen with remote buttons, raw status, and early mods</p></div>
            {#if app.devMode}<button type="button" class="ghost" onclick={() => app.setDevMode(false)} disabled={!!app.busy}>Disable developer mode</button>{/if}
          </header>
          {#if app.devMode}<Developer />
          {:else}
            <div class="note bad dev-warn" role="alert">
              <Icon name="alert" />
              <strong>Developer mode can damage the goggles.</strong>
              <span>It is for people who make mods, and it switches on tools that can do harm:</span>
              <ul>
                <li>The <strong>root terminal</strong> runs every command as root. A wrong command can brick the goggles for good, with no known way to repair them.</li>
                <li><strong>Early mods</strong> are unfinished and unreviewed. They can crash tinkerglass or hang the goggles.</li>
                <li><strong>Downgrades</strong> install an older tinkerglass than the one on the goggles.</li>
                <li>On untested firmware, ADB can try <strong>DJI commands</strong> whose effect is unknown.</li>
              </ul>
              <span>Enable it only if you know what each of these does.</span>
              <div><button class="danger" onclick={() => app.setDevMode(true)} disabled={!!app.busy}>Enable developer mode</button></div>
            </div>
          {/if}
        </section>
      {:else if view === "info"}
        <section class="card tab-card" aria-labelledby="tab-title">
          <header><h2 id="tab-title">Info</h2><p class="muted">What the goggles are doing, and what to check when something doesn't work</p></header>
          <SettingRow title="tinkerglass" description={s?.version ?? "unknown"} />
          <SettingRow title="Firmware" description="{app.fw?.version ?? "unknown"}{fwOk ? "" : ", not tested"}" />
          <SystemStats {info} />
          <SettingRow title="Diagnostics" description="Collects logs and looks for other mod tools, to find out why something doesn't work. It changes nothing on the goggles.">
            <a class="btn" href={resolve("/app/diagnostics")}><Icon name="stethoscope" size={16} /> Open Diagnostics</a>
          </SettingRow>
        </section>
      {:else if !installedMods.length}
        <div class="card empty">
          <span class="ico"><Icon name="puzzle" size={24} /></span>
          <h3>No mods installed yet</h3>
          <p class="muted">Only the core services are installed. Add a mod to see it here.</p>
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  .stack { gap: 20px; }
  .status { display: flex; flex-wrap: wrap; align-items: center; gap: 14px 24px; padding: 14px 18px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .actions button { padding: 0 14px; }
  .full { flex: 1 1 100%; min-width: 0; }
  .lead { display: flex; gap: 14px; align-items: center; min-width: 0; flex: 1 1 300px; }
  .lead h2 { font-size: 20px; font-weight: 720; line-height: 1.25; letter-spacing: -0.01em; }
  .state { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 50%; flex: none; background: var(--surface-2); color: var(--muted); }
  .running .state { background: var(--ok-soft); color: var(--ok); }
  .starting .state { background: var(--accent-soft); color: var(--accent); }
  .lost .state { background: var(--bad-soft); color: var(--bad); }
  .state .dot { width: 14px; height: 14px; }
  .starting .dot { animation: blink 1.2s ease-in-out infinite; }
  @keyframes blink { 50% { opacity: 0.35; } }
  .facts { display: flex; flex-wrap: wrap; align-items: center; gap: 0 14px; margin-top: 2px; color: var(--muted); font-size: 13.5px; }
  .facts > span { display: inline-flex; align-items: center; gap: 5px; }
  .facts .warn { color: var(--warn); font-weight: 650; }
  .facts .link { margin: -10px 0; padding: 10px 0; font-size: 13.5px; }
  .more { max-width: 64ch; margin-top: 6px; font-size: 14.5px; }
  .note > strong { font-size: 17px; font-weight: 700; }
  .op { scroll-margin-block: calc(var(--banners, 0px) + 16px) 16px; }
  .mods-layout { display: grid; grid-template-columns: 210px minmax(0, 1fr); gap: 24px; align-items: start; }
  .mods-rail { min-width: 0; }
  .rail { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .rail a, .phone-nav a { display: flex; align-items: center; min-height: 44px; border-radius: 10px; color: var(--muted); font-size: 15px; font-weight: 650; text-decoration: none; }
  .rail a { gap: 12px; min-width: 0; padding: 0 12px; }
  .rail a:hover { background: var(--surface-2); color: var(--ink); }
  .rail a[aria-current], .phone-nav a[aria-current] { background: var(--accent-soft); color: var(--accent); }
  .rail hr { width: 100%; margin: 10px 0; border: 0; border-top: 1px solid var(--line-strong); }
  .mod-name { flex: 1; min-width: 0; overflow: hidden; line-height: 1.4; text-overflow: ellipsis; white-space: nowrap; }
  .unsaved-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--warn); flex: none; }
  .phone-nav { display: none; }
  .phone-nav select { flex: 1; min-width: 0; font-weight: 650; }
  .phone-nav a { padding-inline: 12px; }
  .mods-detail { min-width: 0; }
  .mods-pane.hidden { display: none; }
  .tab-card { gap: 0; padding: 22px 24px 10px; }
  .tab-card header { padding-bottom: 18px; }
  .tab-card header h2 { font-size: 24px; font-weight: 730; line-height: 1.2; letter-spacing: -0.02em; }
  .tab-card header p { margin-top: 4px; font-size: 14px; }
  .tab-card header.with-action { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px 24px; }
  .tab-card header.with-action > div { min-width: 0; }
  .tab-card header.with-action > button { flex: none; }
  .dev-warn ul { margin: 4px 0; padding-left: 20px; display: grid; gap: 4px; }
  .tab-card > :global(.note) { margin-bottom: 20px; }
  .tab-card > :global(.section-title) { margin-top: 28px; padding-bottom: 10px; }
  .tab-card > :global(.section-title:first-of-type) { margin-top: 0; }
  @media (max-width: 760px) {
    .mods-layout { grid-template-columns: minmax(0, 1fr); gap: 14px; }
    .rail { display: none; }
    .phone-nav { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
    .tab-card { padding: 18px 16px 6px; }
  }
  .empty { justify-items: center; text-align: center; padding: 32px; }
  .empty .ico { display: inline-grid; place-items: center; width: 48px; height: 48px; border-radius: 14px; background: var(--surface-2); color: var(--muted); }
  .upd ul, .down ul { margin: 0; padding-left: 20px; }
</style>
