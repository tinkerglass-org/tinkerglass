<script lang="ts" module>
  import { app } from "#web/app.svelte.ts";
  /** Mods is where they are installed while goggles with tinkerglass are connected, the public list otherwise; also before an
   *  update they need first (UpdateRequired). */
  export const showsTabs = (): boolean => !!app.status?.installed &&
    (["marketplace", "install", "working"].includes(app.screen) || app.screen === "overview" && !app.outdated);
</script>

<script lang="ts">
  import { resolve } from "$app/paths";
  import { appHref } from "#web/app-route.ts";
  import { draft } from "#web/mod-draft.svelte.ts";
  import Icon from "./Icon.svelte";

  let { running = false, inApp = false, inCatalog = false }: { running?: boolean; /** the app is open */ inApp?: boolean;
    /** the public list or a mod's page is open */ inCatalog?: boolean } = $props();
  const connected = $derived(showsTabs());
  const working = $derived(connected && app.screen === "working");
  const atMods = $derived(connected && app.screen !== "overview");
  const changes = $derived(draft.fits(app.status) ? draft.count : null);
</script>

{#snippet place(href: string, icon: "goggles" | "grid", label: string, current: boolean, locked: boolean)}
  <a href={locked ? undefined : href} role={locked ? "link" : undefined} aria-disabled={locked || undefined} aria-current={current ? "page" : undefined}>
    <Icon name={icon} size={18} /> {label}
    {#if icon === "goggles" && running}<span class="dot live" title="tinkerglass is running"></span><span class="sr">(tinkerglass is running)</span>{/if}
    {#if icon === "grid" && changes}<span class="count">{changes}<span class="sr"> {changes === 1 ? "change" : "changes"} not applied yet</span></span>{/if}</a>
{/snippet}

<div class="places">
  <!-- from another page the way back to a running operation stays open -->
  {@render place(appHref(), "goggles", "My goggles", inApp && !atMods, working && inApp)}
  {@render place(connected ? resolve("/app/install") : resolve("/mods"), "grid", "Mods", inCatalog || inApp && atMods, working || connected && !atMods && !!app.occupied)}
</div>

<style>
  .places { display: flex; gap: 4px; }
  a { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; padding: 0 14px; border-radius: 10px;
    color: var(--muted); font-size: 15px; font-weight: 650; line-height: 1.5; text-decoration: none; white-space: nowrap; }
  a:hover:not([aria-disabled], [aria-current]) { background: var(--surface-2); color: var(--ink); }
  a[aria-current] { background: var(--accent-soft); color: var(--accent); }
  a[aria-disabled] { opacity: 0.5; cursor: default; }
  .dot { color: var(--ok); }
  .count { min-width: 22px; padding: 0 6px; border-radius: 999px; background: var(--accent); color: var(--accent-ink);
    font-size: 13px; line-height: 22px; font-weight: 700; text-align: center; font-variant-numeric: tabular-nums; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  @media (max-width: 600px) { a { padding: 0 10px; gap: 6px; } }
  @media (max-width: 380px) { a > :global(svg) { display: none; } }
</style>
