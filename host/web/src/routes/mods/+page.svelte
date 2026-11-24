<script lang="ts">
  import { resolve } from "$app/paths";
  import type { Manifest } from "#core/manifest.ts";

  const found = import.meta.glob("../../../../../mods/*/mod.json", { eager: true, import: "default" }) as Record<string, Manifest>;
  const mods = Object.values(found).filter((m) => !m.experimental).sort((a, b) => a.name.localeCompare(b.name));
</script>

<svelte:head><title>tinkerglass — mods</title></svelte:head>

<section class="wrap stack page">
  <h1>Mods</h1>
  <p class="muted">Every mod is built from this project's source and installed from the app. The display and menu services are part of every install.</p>
  <div class="grid">
    {#each mods as m (m.id)}
      <article class="card">
        <h2>{m.name}</h2>
        <p>{m.summary}</p>
        {#if m.description}<p class="small muted">{m.description}</p>{/if}
        {#if m.capabilities?.length}<p class="small">Does: {m.capabilities.join(" · ")}</p>{/if}
        <p class="small muted">Version {m.version}{m.firmware ? ` · tested on firmware ${m.firmware.join(", ")}` : ""}</p>
        <div class="row small links">
          {#if m.links?.source}<a href={m.links.source}>Source</a>{/if}
          {#each m.links?.companions ?? [] as c (c.url)}<a href={c.url}>{c.label}</a>{/each}
        </div>
      </article>
    {/each}
  </div>
  <div><a class="btn primary" href={resolve("/app")}>Install from the app</a></div>
</section>

<style>
  .page { padding-block: 32px 40px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(300px, 100%), 1fr)); gap: 16px; }
  @media (pointer: coarse), (max-width: 600px) { .links a { display: inline-flex; align-items: center; min-height: 44px; min-width: 44px; } }
</style>
