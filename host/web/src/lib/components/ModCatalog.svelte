<script lang="ts">
  import { isAlpha, modMaturity, validateManifest } from "#core/mod/manifest.ts";

  // screenshots: a card picture per mod id (none: a tile with the mod's name)
  let { found, screenshots = {}, showAlpha = false }: { found: Record<string, unknown>; screenshots?: Record<string, string>; showAlpha?: boolean } = $props();
  const catalog = $derived.by(() => {
    try {
      return {
        mods: Object.entries(found).map(([path, value]) => validateManifest(value, path))
          .filter((m) => showAlpha || !isAlpha(m)).sort((a, b) => a.name.localeCompare(b.name)),
        error: null,
      };
    } catch (error) {
      return { mods: [], error: error instanceof Error ? error.message : String(error) };
    }
  });
  const label = (s: string) => s[0].toUpperCase() + s.slice(1);
</script>

{#if catalog.error}
  <div class="note bad" role="alert">{catalog.error}</div>
{:else}
  <div class="grid">
    {#each catalog.mods as m (m.id)}
      <article class="mod">
        {#if screenshots[m.id]}
          <img src={screenshots[m.id]} alt="" loading="lazy" />
        {:else}
          <span class="tile" aria-hidden="true">{m.name}</span>
        {/if}
        <div class="body">
          <h2>{m.name}{#if modMaturity(m) !== "stable"} <span class="pill warn">{label(modMaturity(m))}</span>{/if}</h2>
          <p>{m.summary}</p>
          {#if m.description}<p class="small muted">{m.description}</p>{/if}
          {#if m.capabilities?.length}<p class="small">Does: {m.capabilities.join(" · ")}</p>{/if}
          <p class="small muted">Version {m.version}{m.schema === 2 && m.firmware ? ` · tested on firmware ${m.firmware.join(", ")}` : ""}</p>
          <div class="row small links">
            {#if m.links?.source}<a href={m.links.source}>Source</a>{/if}
            {#each m.links?.companions ?? [] as c (c.url)}<a href={c.url}>{c.label}</a>{/each}
          </div>
        </div>
      </article>
    {/each}
  </div>
{/if}

<style>
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(300px, 100%), 1fr)); gap: 16px; }
  .mod { display: flex; flex-direction: column; min-width: 0; background: var(--surface); border: 1px solid var(--line); border-radius: var(--r); overflow: hidden; }
  .mod img, .tile { width: 100%; aspect-ratio: 16 / 9; object-fit: contain; background: #000; display: block; border-bottom: 1px solid var(--line); }
  .tile { display: grid; place-items: center; background: var(--surface-2); color: var(--muted); font-size: 22px; font-weight: 700; }
  .body { display: grid; gap: 10px; align-content: start; padding: 18px 20px 20px; }
  h2 { font-size: 18px; }
  @media (pointer: coarse), (max-width: 600px) { .links a { display: inline-flex; align-items: center; min-height: 44px; min-width: 44px; } }
</style>
