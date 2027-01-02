<script lang="ts">
  // The marketplace on the start page: the most downloaded mods and a search.
  import { onMount } from "svelte";
  import { resolve } from "$app/paths";
  import { homeCatalog, type HomeCatalog } from "#web/home.ts";
  import { modIcon } from "#web/mod-icons.ts";
  import { listKnownMods, proxiedImageUrls, type KnownMod } from "#web/mod-proxy.ts";
  import { authorNames } from "#core/mod/manifest.ts";
  import Icon from "./Icon.svelte";

  const SHOWN = 24;
  let catalog = $state.raw<HomeCatalog | null>(null);
  let failed = $state(false);
  let query = $state("");
  const searching = $derived(!!query.trim());
  const found = $derived(catalog?.search(query) ?? []);
  const all = $derived(catalog?.search("").length ?? 0);
  const shown = $derived(searching ? found : found.slice(0, SHOWN));

  async function load() {
    failed = false;
    try { catalog = homeCatalog(await listKnownMods()); }
    catch { failed = true; }
  }
  onMount(() => void load());

  const picture = ({ source, tag, id, sha256, manifest }: KnownMod) => proxiedImageUrls(source, tag, id, sha256, manifest.images?.slice(0, 1), 640)[0];
  const details = ({ source, tag, id, sha256 }: KnownMod) => resolve("/mod/[host]/[owner]/[repo]/[tag]", {
    host: new URL(source.url).hostname, owner: source.owner, repo: source.repo, tag,
  }) + `?mod=${encodeURIComponent(id)}&sha256=${sha256}`;
</script>

<div class="intro">
  <h2>A marketplace anyone can publish to</h2>
  <p class="lead">{#if catalog}{catalog.mods} mods from {catalog.makers} makers so far.{" "}{/if}Each one lives in its own public repository.
    The ones below were built by tinkerglass or checked by a maintainer.</p>
</div>
<div class="tools">
  <label><span class="sr">Search mods</span>
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></svg>
    <input type="search" placeholder="Name, maker or what it does" bind:value={query} disabled={!catalog} /></label>
  <p class="muted" role="status">{!catalog ? failed ? "" : "Loading the mods" : searching ? `${found.length} of ${all} mods` : "Most downloaded first"}</p>
</div>
<div class="panel">
  {#if failed}
    <p class="none" role="alert">The marketplace can't be reached right now. <button type="button" class="link" onclick={load}>Try again</button></p>
  {:else if catalog && !found.length}
    <p class="none">No checked mod does that yet. <a href="#build">You could build it.</a></p>
  {:else}
    <ul class:short={!searching} aria-busy={!catalog}>
      {#if catalog}
        {#each shown as { mod, pictured } (mod.id)}
          {@const image = picture(pictured)}
          <li><a href={details(mod)}>
            <span class="pic">{#if image}<img src={image} alt="" loading="lazy" />{:else}<Icon name={modIcon(mod.id)} size={22} />{/if}</span>
            <span class="text"><strong>{mod.manifest.name}</strong>
              <span class="what">{mod.manifest.summary}</span>
              <span class="by">by {authorNames(mod.manifest).join(", ") || mod.source.owner}</span></span>
          </a></li>
        {/each}
      {:else}
        {#each { length: SHOWN }, i (i)}<li class="skeleton" aria-hidden="true"><span class="pic"></span><span class="text"><i></i><i></i></span></li>{/each}
      {/if}
    </ul>
  {/if}
  <a class="btn wide" href={resolve("/mods")}>See every mod <Icon name="arrow" size={18} /></a>
</div>

<style>
  .intro { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 7fr); gap: 20px 72px; align-items: end; }
  .tools { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 20px; margin: 40px 0 24px; }
  label { position: relative; flex: 1 1 300px; max-width: 460px; }
  label svg { position: absolute; left: 15px; top: 14px; color: var(--muted); }
  input[type="search"] { width: 100%; min-height: 48px; padding: 0 16px 0 46px; border-radius: 10px; font-size: 16px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .panel { padding: 10px 24px 20px; border: 1px solid var(--line); border-radius: 20px; background: var(--surface); box-shadow: inset 0 1px 0 var(--home-edge), var(--home-shadow); }
  .panel > .btn { margin-top: 20px; }
  ul { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); column-gap: 28px; margin: 0; padding: 0; list-style: none; }
  li { border-bottom: 1px solid var(--line); }
  li > a, .skeleton { display: grid; grid-template-columns: 104px minmax(0, 1fr); gap: 14px; align-items: center; min-height: 90px; padding: 14px 0; }
  li > a { height: 100%; color: inherit; text-decoration: none; }
  li > a:hover strong { color: var(--accent); text-decoration: underline; }
  .pic { display: grid; place-items: center; width: 104px; height: 59px; border-radius: 7px; overflow: hidden; background: var(--surface-2); color: var(--muted); }
  .pic img { display: block; width: 100%; height: 100%; object-fit: cover; }
  .text { min-width: 0; line-height: 1.35; }
  .text > * { display: block; }
  strong { font-size: 16px; font-weight: 660; line-height: 1.3; }
  .what, .by { margin-top: 2px; overflow: hidden; }
  .what { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; font-size: 14px; }
  .by { color: var(--muted); font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
  .skeleton i { height: 12px; border-radius: 4px; background: var(--surface-2); }
  .skeleton i + i { width: 60%; margin-top: 8px; }
  .none { padding: 32px 0; border-bottom: 1px solid var(--line); font-size: 16px; }
  @media (max-width: 960px) { .intro { grid-template-columns: minmax(0, 1fr); } ul { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  @media (max-width: 640px) {
    .panel { padding: 4px 16px 16px; }
    ul { grid-template-columns: minmax(0, 1fr); }
    .short li:nth-child(n + 9) { display: none; }
  }
</style>
