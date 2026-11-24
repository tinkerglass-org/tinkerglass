<script lang="ts">
  // Background panel: pick a picture, preview it at 1920×1080, upload it as
  // "My picture" (converted to JPEG in the browser) and choose it as the
  // background. The other choices (the generated backgrounds, DJI's) are made
  // on the goggles, or in the settings form below.
  import { app } from "#web/app.svelte.ts";
  import { devPath } from "#core/contract.ts";
  import { shq } from "#core/device.ts";
  import { configText, parseConfig, type Manifest } from "#core/manifest.ts";
  import { toScreenJpeg } from "./image.ts";

  let { manifest }: { manifest: Manifest } = $props();

  let file = $state<File | null>(null);
  let fit = $state<"cover" | "contain">("cover");
  let preview = $state<string | null>(null);

  $effect(() => {
    const f = file;
    if (!f) { preview = null; return; }
    let url: string | null = null;
    toScreenJpeg(f, fit, 0.6).then((jpg) => { url = URL.createObjectURL(new Blob([jpg], { type: "image/jpeg" })); preview = url; });
    return () => { if (url) URL.revokeObjectURL(url); };
  });

  async function apply() {
    if (!file || !app.dev) return;
    const jpg = await toScreenJpeg(file, fit);
    const conf = (await app.dev.sh(`cat ${shq(devPath("config", "background.conf"))} 2>/dev/null`)).out;
    await app.setConfig("background", configText(manifest, { ...parseConfig(manifest, conf), picture: "My picture" }), false);
    if (app.error) return;
    await app.setData("background", "background_disconnect.jpg", jpg, true);
    file = null;
  }
  async function remove() {
    if (!app.dev) return;
    await app.dev.sh(`rm -f ${shq(devPath("data", "background/background_disconnect.jpg"))}`);
    await app.restart();
  }
</script>

<div class="stack tight">
  <label class="small">Picture
    <input id="bg-file" type="file" accept="image/*" onchange={(e) => (file = e.currentTarget.files?.[0] ?? null)} /></label>
  {#if preview}
    <img src={preview} alt="Preview at 1920×1080" />
    <div class="row small">
      <label><input type="radio" name="bg-fit" value="cover" bind:group={fit} /> fill</label>
      <label><input type="radio" name="bg-fit" value="contain" bind:group={fit} /> fit</label>
    </div>
    <div><button class="primary" onclick={apply} disabled={!!app.busy}>Use as background</button></div>
  {/if}
  <p class="small muted">The drawn backgrounds (tinkerglass, Dusk, Aurora, Stars, Contours, Graphite) and DJI's are chosen on the goggles: More → tinkerglass → Background.</p>
  <div><button class="link" onclick={remove} disabled={!!app.busy}>Delete my picture</button></div>
</div>

<style>
  .tight { gap: 8px; }
  label.small { display: grid; gap: 4px; }
  img { width: 100%; border-radius: 6px; aspect-ratio: 16 / 9; object-fit: cover; }
</style>
