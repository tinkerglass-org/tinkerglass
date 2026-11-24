<script lang="ts">
  import type { Component } from "svelte";
  import { app } from "#web/app.svelte.ts";
  import { devPath } from "#core/contract.ts";
  import { shq } from "#core/device.ts";
  import { configText, needsReload, parseConfig, type Manifest } from "#core/manifest.ts";

  let { id, version, manifest }: { id: string; version: string; manifest?: Manifest } = $props();

  // first-party panels: mods/<id>/web/Panel.svelte, compiled into the site
  const panels = import.meta.glob("../../../../../mods/*/web/Panel.svelte") as Record<string, () => Promise<{ default: Component<{ manifest: Manifest }> }>>;
  const panelKey = $derived(Object.keys(panels).find((k) => k.includes(`/mods/${id}/web/`)));

  let values = $state<Record<string, boolean | string | number>>({});
  let changed = $state<string[]>([]);   // keys edited since the last load or save
  const dirty = $derived(changed.length > 0);
  const reload = $derived(!!manifest && needsReload(manifest, changed));
  const edit = (key: string, v: boolean | string | number) => {
    values[key] = v;
    if (!changed.includes(key)) changed = [...changed, key];
  };

  $effect(() => {
    if (!manifest?.config || !app.dev) return;
    void app.status;   // read again after every refresh: the goggles or a panel may have changed it
    app.dev.sh(`cat ${shq(devPath("config", `${id}.conf`))} 2>/dev/null`).then((r) => {
      values = parseConfig(manifest!, r.out);
      changed = [];
    });
  });

  async function upload(slot: { file: string; max_kb: number }, input: HTMLInputElement) {
    const f = input.files?.[0];
    if (!f) return;
    if (f.size > slot.max_kb * 1024) { app.error = `${f.name} is larger than ${slot.max_kb} KB`; return; }
    await app.setData(id, slot.file, new Uint8Array(await f.arrayBuffer()), true);
    input.value = "";
  }
</script>

<article class="card mod">
  <div class="stack tight">
    <h3>{manifest?.name ?? id} <span class="muted small">{version}</span></h3>
    {#if manifest}<p>{manifest.summary}</p>{/if}
    {#if manifest?.links?.companions?.length}
      <p class="small">Works with: {#each manifest.links.companions as c, i (c.url)}{i ? ", " : ""}<a href={c.url}>{c.label}</a>{/each}</p>
    {/if}
  </div>

  {#if panelKey && manifest}
    {#await panels[panelKey]() then mod}
      <mod.default {manifest} />
    {/await}
  {/if}

  {#if manifest?.config}
    <form class="stack tight" onsubmit={(e) => { e.preventDefault(); app.setConfig(id, configText(manifest!, values), reload); changed = []; }}>
      {#each Object.entries(manifest.config) as [key, f] (key)}
        {#if f.type === "bool"}
          <label class="check"><input type="checkbox" id="{id}-{key}" checked={!!values[key]} onchange={(e) => edit(key, e.currentTarget.checked)} /> {f.label}</label>
        {:else if f.type === "enum"}
          <label class="small">{f.label}
            <select id="{id}-{key}" value={String(values[key] ?? f.default)} onchange={(e) => edit(key, e.currentTarget.value)}>
              {#each f.options ?? [] as o (o)}<option>{o}</option>{/each}
            </select></label>
        {:else if f.type === "int"}
          <label class="small">{f.label} <span class="muted">{values[key] ?? f.default}{f.unit ?? ""}</span>
            <input id="{id}-{key}" type="range" min={f.min ?? 0} max={f.max ?? 100} step={f.step ?? 1}
              value={Number(values[key] ?? f.default)} oninput={(e) => edit(key, Number(e.currentTarget.value))} /></label>
        {:else}
          <label class="small">{f.label}
            <input id="{id}-{key}" type="text" value={String(values[key] ?? f.default)} oninput={(e) => edit(key, e.currentTarget.value)} /></label>
        {/if}
        {#if f.help}<span class="small muted">{f.help}</span>{/if}
      {/each}
      {#if dirty}<div><button class="primary" disabled={!!app.busy}>{reload ? "Save and restart mods" : "Save"}</button></div>{/if}
    </form>
  {/if}

  {#if manifest?.data && !panelKey}
    {#each Object.entries(manifest.data) as [key, slot] (key)}
      <label class="small">{slot.label}
        <input id="{id}-data-{key}" type="file" accept={slot.accept} onchange={(e) => upload(slot, e.currentTarget)} /></label>
    {/each}
  {/if}

  {#if manifest}
    <details class="small">
      <summary>Details</summary>
      {#if manifest.description}<p>{manifest.description}</p>{/if}
      {#if manifest.capabilities?.length}<p>Does: {manifest.capabilities.join(" · ")}</p>{/if}
      {#if manifest.firmware}<p>Tested on firmware {manifest.firmware.join(", ")}</p>{/if}
      {#if manifest.links?.source}<p><a href={manifest.links.source}>Source code</a></p>{/if}
    </details>
  {/if}
</article>

<style>
  /* a mod's card wears the accent gradient along its top edge */
  .mod { position: relative; overflow: hidden; transition: box-shadow 0.2s, border-color 0.2s; }
  .mod::before { content: ""; position: absolute; inset: 0 0 auto; height: 3px; background: var(--grad); }
  .mod:hover, .mod:focus-within { box-shadow: var(--shadow-lg); border-color: color-mix(in srgb, var(--accent) 30%, var(--line)); }
  h3 .muted { font-weight: 500; }
  .tight { gap: 6px; }
  label.small { display: grid; gap: 4px; }
</style>
