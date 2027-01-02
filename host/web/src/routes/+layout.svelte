<script lang="ts">
  import "../app.css";
  import { onMount } from "svelte";
  import { afterNavigate, goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { app } from "#web/app.svelte.ts";
  import AppTabs, { showsTabs } from "#web/components/AppTabs.svelte";
  import Banner from "#web/components/Banner.svelte";
  import Icon from "#web/components/Icon.svelte";
  import UpdateNotice from "#web/components/UpdateNotice.svelte";
  import { connection } from "#web/connection.svelte.ts";
  import { desktopBridge } from "#web/desktop.ts";
  import { firmwareWarning } from "#web/firmware.ts";
  import { noticeId } from "#web/notices.ts";
  import { COLORS, DARK } from "#web/pwa.ts";
  import { DISCORD_URL, IS_DEV, PREVIEW_PR, PREVIEW_TITLE, PREVIEW_URL, REPO_URL, SITE_URL, SOURCE, VERSION } from "#web/site.ts";
  import { nextThemeMode, themeColorFor, themeLabel } from "#web/theme.ts";
  import { theme } from "#web/theme.svelte.ts";
  import { trayLines } from "#web/tray.ts";
  import { updates } from "#web/update.svelte.ts";
  import firmware from "../../../../contract/firmware.json";
  let { children } = $props();

  // the desktop app's window: its menu says where to go, its tray shows the goggles' state
  const desktop = desktopBridge();
  let inApp = $state(false);   // set after mount: the prerendered page is the website's
  const DESKTOP_PAGES = { app: "/app", mods: "/mods", about: "/about", settings: "/app/settings" } as const;
  $effect(() => { desktop?.setStatus({ lines: app.g ? trayLines(app.status) : [], busy: app.writing }); });
  onMount(() => {
    const stopTheme = theme.start();
    updates.idle = () => !app.g && !app.busy;   // nothing connected, nothing running: a switch costs nothing
    updates.busy = () => !!app.busy;
    void updates.start();
    if (desktop) {
      document.documentElement.dataset.desktop = "";
      inApp = true;
      desktop.onNavigate(({ go, theme: mode }) => {
        if (go) void goto(resolve(DESKTOP_PAGES[go]));
        if (mode) theme.set(mode);
      });
    }
    return stopTheme;
  });
  // closing the tab mid-operation (install, apply, restart) leaves the goggles half-changed: the
  // browser's own "leave site?" box. Attached only while busy, a handler costs the page its bfcache.
  // Connecting changes nothing worth keeping, and a reload is the way out when it hangs.
  const LEAVABLE = ["Connecting", "Reconnecting"];
  $effect(() => {
    if (!app.busy || LEAVABLE.includes(app.busy)) return;
    const guard = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };   // returnValue: older browsers
    addEventListener("beforeunload", guard);
    return () => removeEventListener("beforeunload", guard);
  });
  const fwWarn = $derived(firmwareWarning(connection.fw, connection.connected));
  const here = (p: string) => page.url.pathname.endsWith(p) ? "page" : undefined;
  // the app's state is in this bundle anyway (UpdateNotice); the header shows whether the mods run
  const onApp = $derived(!!(here("/app/") || here("/app/install/")));
  const tabs = $derived((onApp || inApp) && showsTabs());
  const onCatalog = $derived(!!here("/mods/") || page.url.pathname.includes("/mod/"));
  const running = $derived(connection.connected && app.running && !app.lost);
  // in the app the page scrolls by itself, not the window, which SvelteKit puts back to the top
  let main: HTMLElement;
  let banners = $state(0);   // their height: what sticks below them needs it
  afterNavigate(({ to }) => { if (inApp && !to?.url.hash) main.scrollTop = 0; });
  /** The app's menu opens under its button. */
  const openMenu = (e: MouseEvent & { currentTarget: HTMLElement }) => {
    const r = e.currentTarget.getBoundingClientRect();
    desktop?.showMenu(Math.round(r.left), Math.round(r.bottom + 4));
  };
</script>

<svelte:head>
  <title>tinkerglass</title>
  <!-- browser and installed-app title bar: the page background (app.css --bg; previews: --warn-soft) -->
  {#if theme.mode === "system"}
    <meta name="theme-color" media="(prefers-color-scheme: light)" content={SOURCE === "preview" ? COLORS.warnSoft : COLORS.bg} />
    <meta name="theme-color" media="(prefers-color-scheme: dark)" content={SOURCE === "preview" ? DARK.warnSoft : DARK.bg} />
  {:else}
    <meta name="theme-color" content={themeColorFor(theme.mode, SOURCE === "preview")} />
  {/if}
</svelte:head>

{#snippet mark()}
  <!-- the two-lens mark of docs/images/mark.svg, in the theme's colours -->
  <svg viewBox="66 132 380 248" width="42" height="28" aria-hidden="true" fill="none" stroke="var(--accent)" stroke-width="40"><circle cx="190" cy="256" r="104" /><circle cx="190" cy="256" r="38" fill="var(--accent)" stroke="none" /><circle cx="322" cy="256" r="104" opacity="0.45" /></svg>
{/snippet}

{#snippet themeButton(named = false)}
  <button
    type="button"
    class={named ? "theme-named" : "theme-btn ghost"}
    onclick={() => theme.cycle()}
    aria-label={`Theme: ${themeLabel(theme.mode)} (switch to ${themeLabel(nextThemeMode(theme.mode))})`}
    title={`Theme: ${themeLabel(theme.mode)} (switch to ${themeLabel(nextThemeMode(theme.mode))})`}
  >
    <Icon name={theme.mode === "light" ? "sun" : theme.mode === "dark" ? "moon" : "contrast"} size={18} />
    {#if named}Theme: {themeLabel(theme.mode)}{/if}
  </button>
{/snippet}

<div class="banners" bind:offsetHeight={banners}>
  {#if inApp}
    <header class="bar">
      <nav class="row" aria-label="Pages" data-connected={tabs || undefined}>
        <AppTabs {running} inApp={onApp} inCatalog={onCatalog} />
        <a href={resolve("/app/settings")} aria-current={here("/app/settings/")}><Icon name="settings" size={18} /> Settings</a>
      </nav>
      <div class="tools">
        {#each [["github", "GitHub", REPO_URL], ["discord", "Discord", DISCORD_URL], ["globe", "Website", SITE_URL]] as const as [icon, label, url] (icon)}
          <a class="theme-btn out" href={url} target="_blank" rel="noopener" aria-label={label} title={label}><Icon name={icon} size={18} /></a>
        {/each}
        {@render themeButton()}
        <button type="button" class="theme-btn ghost more" onclick={openMenu} aria-haspopup="menu" aria-label="More" title="More"><Icon name="more" size={20} /></button>
      </div>
    </header>
  {/if}
  {#snippet unreviewed()}
    <span class="pv-body">Nobody has reviewed it yet. Use it only if you trust the change.</span>
  {/snippet}
  {#if SOURCE === "preview"}
    <Banner id={IS_DEV ? "dev-build" : noticeId("preview-pr", PREVIEW_PR ?? "unknown")} tone="warn" more="More..."
      children={IS_DEV ? undefined : unreviewed}>
      {#snippet title(why)}
        <span class="pv-head">
          {#if IS_DEV}
            <strong>Development build: latest main branch, not a release.</strong>
            <span class="pv-sub">This build may be unstable; use <a href={SITE_URL}>tinkerglass.org</a> for normal use.</span>
          {:else}
            <span><strong>Unchecked code: a preview of
              {#if PREVIEW_URL}<a href={PREVIEW_URL} target="_blank" rel="noopener">pull request #{PREVIEW_PR}</a>{:else}a pull request{PREVIEW_PR ? ` (#${PREVIEW_PR})` : ""}{/if}.</strong>
              {@render why()}</span>
            {#if PREVIEW_TITLE}<span class="pv-title" title={PREVIEW_TITLE}>{PREVIEW_TITLE}</span>{/if}
          {/if}
        </span>
      {/snippet}
    </Banner>
  {/if}
  <!-- Temporary notice until firmware 01.00.1700 is supported; remove once verified. -->
  <Banner id="zv902-fw-01.00.1700-advisory" tone="bad" testid="fw-1700-warning"
    title="Do not update DJI Goggles 3 to firmware 01.00.1700 yet">
    tinkerglass is tested on firmware {firmware.platforms.zv902.latest} only. Firmware 01.00.1700 is not supported yet — stay on {firmware.platforms.zv902.latest} and do not update with DJI Fly or DJI Assistant 2 until support is announced.
  </Banner>
  {#if fwWarn}
    <!-- per platform and version: another firmware warns again -->
    <Banner id={noticeId(`fw-${fwWarn.kind}`, connection.fw?.platform ?? "unknown", connection.fw?.version || "unknown")}
      tone="warn" testid="fw-warning" title={fwWarn.title}>
      {fwWarn.body}
    </Banner>
  {/if}
</div>

{#if !inApp}<header class="top">
  <div class="wrap top-in" class:tight={showsTabs()}>
    <a class="brand" href={resolve("/")}>
      {@render mark()}
      tinkerglass
    </a>
    <nav aria-label="App" data-connected={tabs || undefined}><AppTabs {running} inApp={onApp} inCatalog={onCatalog} /></nav>
    <nav class="row site" aria-label="Site">
      <a class="hide-s" href={resolve("/about")} aria-current={here("/about/")}>About</a>
      {#each [["discord", "Discord", DISCORD_URL], ["github", "GitHub", REPO_URL]] as const as [icon, label, url] (icon)}
        <a class="theme-btn out" href={url} aria-label={label} title={label}><Icon name={icon} size={20} /></a>
      {/each}
    </nav>
  </div>
</header>{/if}

<main bind:this={main} style:--banners={`${banners}px`}>{@render children()}</main>

<footer>
  <div class="wrap foot">
    <div class="project">
      <span class="brand">{@render mark()} tinkerglass</span>
      <!-- toolya's attribution must stay in the footer and on the About page, which the desktop app shows instead (its AGPL section 7(b) term, see NOTICE) -->
      <p class="muted">
        tinkerglass {VERSION} is <a href="{REPO_URL}/blob/main/LICENSE">free software</a>, based on
        toolya - <a href="https://toolya.dev">https://toolya.dev</a> and <a href="https://github.com/grom-labs/natartos">natartos</a>,
        not affiliated with, authorized, or endorsed by DJI. No tracking.
      </p>
      {@render themeButton(true)}
    </div>
    <div class="col">
      <h3>Use it</h3>
      <ul>
        <li><a href={resolve("/app")}>My goggles</a></li>
        <li><a href={resolve("/mods")}>Mods</a></li>
        <li><a href="{resolve("/")}#desktop">Desktop app</a></li>
      </ul>
    </div>
    <div class="col">
      <h3>Open source</h3>
      <ul>
        <li><a href={REPO_URL}>GitHub</a></li>
        <li><a href="https://codeberg.org/tinkerglass">Codeberg mirror</a></li>
        <li><a href={resolve("/about")}>About, credits and licenses</a></li>
      </ul>
    </div>
    <div class="col">
      <h3>Community</h3>
      <ul>
        <li><a href={DISCORD_URL}>Discord</a></li>
        <li><a href="{REPO_URL}/issues">Report a problem</a></li>
      </ul>
    </div>
  </div>
</footer>

<UpdateNotice />

<style>
  /* stay on screen while scrolling, on every page */
  .banners { position: sticky; top: 0; z-index: 10; }
  a:is(:global(.warn) *) { color: inherit; text-decoration: underline; }
  .pv-body { display: block; padding-bottom: 4px; }
  /* the PR's title on a second line, one line long (the full title on hover and on the PR) */
  .pv-head { display: flex; flex-direction: column; min-width: 0; }
  .pv-sub { font-size: 14px; font-weight: 400; }
  .pv-title { font-size: 0.93em; font-weight: 400; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .top { border-bottom: 1px solid var(--line); background: color-mix(in srgb, var(--surface) 82%, transparent); backdrop-filter: blur(10px) saturate(1.4); }
  /* one width on every page, whatever the page's own, so nothing moves between pages */
  .top .top-in, :global(html:not([data-desktop])) .banners :global(.wrap) { max-width: 1280px; }
  .top-in { display: flex; align-items: center; gap: 28px; padding-block: 12px; }
  .brand { display: inline-flex; gap: 10px; align-items: center; font-weight: 760; font-size: 19px; color: var(--ink); text-decoration: none; letter-spacing: -0.02em; }
  nav.row { gap: 4px; flex-wrap: nowrap; }
  .site { margin-left: auto; }
  nav a { color: var(--muted); text-decoration: none; font-weight: 600; padding: 8px 12px; border-radius: 8px; transition: background-color 0.15s, color 0.15s; }
  nav a:hover { color: var(--ink); background: var(--accent-soft); }
  nav a[aria-current="page"] { color: var(--accent); background: var(--accent-soft); }
  /* the desktop app's header */
  .bar { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 6px 16px; border-bottom: 1px solid var(--line); background: var(--surface); }
  .bar a { display: inline-flex; align-items: center; gap: 8px; }
  .tools { display: flex; align-items: center; gap: 2px; }
  .bar .theme-btn { justify-content: center; color: var(--ink); }
  .bar .out:hover { background: var(--accent-soft); }
  .bar .more :global(svg) { stroke-width: 3; }
  .theme-btn { width: 38px; height: 38px; min-height: 0; padding: 0; border-radius: 8px; color: var(--muted); }
  .site .theme-btn { display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px; }
  .theme-named { white-space: nowrap; }
  main { min-height: 62vh; }
  footer { margin-top: 56px; border-top: 1px solid var(--line); }
  .foot { max-width: 1280px; display: grid; grid-template-columns: minmax(0, 5fr) repeat(3, minmax(0, 2fr)); gap: 32px; padding-block: 48px; }
  .project { display: grid; gap: 12px; align-content: start; justify-items: start; }
  .project .brand { font-size: 17px; }
  .project p { max-width: 46ch; font-size: 14px; }
  .project p a { color: inherit; overflow-wrap: anywhere; }
  .col h3 { margin-bottom: 6px; font-weight: 660; }
  .col ul { margin: 0; padding: 0; list-style: none; }
  .col a { display: inline-block; padding-block: 5px; color: var(--ink); text-decoration: none; }
  .col a:hover { text-decoration: underline; }
  @media (max-width: 960px) { .foot { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  @media (max-width: 600px) { .project { grid-column: 1 / -1; } }
  @media (max-width: 600px) {
    .top-in { padding-block: 8px; gap: 4px; }
    /* touch targets: the brand and the nav links get the full 44 px row; the brand shrinks to its mark */
    .brand, nav a { min-height: 44px; display: inline-flex; align-items: center; }
    .top .brand { font-size: 0; gap: 0; }
    nav a { padding-inline: 10px; }
    .bar { padding: 4px 8px; }
    .theme-btn { width: 44px; height: 44px; }
    .hide-s { display: none !important; }
  }
  /* no room for these; the More menu links to them, too */
  @media (max-width: 640px) { .bar .out { display: none; } }
  @media (max-width: 460px) {
    .bar { gap: 2px; padding: 4px; }
    .bar nav.row, .bar :global(.places) { gap: 2px; }
    .bar nav a, .bar :global(.places a) { padding-inline: 7px; font-size: 14px; }
    .bar nav :global(a > svg) { display: none; }
    .bar .theme-btn { width: 36px; }
  }
  /* the footer has these, too; the running dot and the number of changes need the room */
  @media (max-width: 460px) { .tight .site { display: none; } }
  @media (max-width: 374px) { .site { display: none; } }
</style>
