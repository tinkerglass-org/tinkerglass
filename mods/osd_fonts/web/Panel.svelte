<script module lang="ts">
  /** The settings this panel shows itself; the mod card's form leaves them out. */
  export const handles = ["bf_font", "inav_font", "goggles_font"];
</script>

<script lang="ts">
  // osd_fonts: two parts. The flight controller's overlay, one font per flight controller: a preset,
  // or a font sheet (.png, .mcm) or a TTF turned here into that controller's two finished atlases
  // (.dpf). The goggles' own readouts: one typeface, and any font file turned into an atlas (.ofa).
  // The goggles convert nothing: both files hold the finished pixels.
  import { app } from "#web/app.svelte.ts";
  import type { Manifest } from "#core/mod/manifest.ts";
  import { dataPath } from "#core/goggles.ts";
  import { ATLASES, buildFcFile, gridGlyphs, sheetGlyphs, type Fc } from "./atlas.ts";
  import { drawRow, loadFontFace, ttfGlyphs } from "./canvas.ts";
  import { readSheets } from "./dpf.ts";
  import { decodeMcm, decodeSheetPng, type CellGrid } from "./fontsheet.ts";
  import { buildOfa, drawSample, fontToFaces, ofaGlyphs } from "./ofa.ts";

  let { manifest }: { manifest: Manifest } = $props();

  const ID = "osd_fonts";
  const OFA = "osd_fonts.ofa";
  const ASSETS = `/vendor/tinkerglass/current/mods/${ID}/assets`;
  const FC = {
    bf: { key: "bf_font", slot: "bf_pack", title: "Betaflight overlay", native: "betaflight", battery: 0x90 },
    inav: { key: "inav_font", slot: "inav_pack", title: "INAV overlay", native: "inav", battery: 0x63 },
  } as const;
  const FCS = ["bf", "inav"] as const;
  const gfonts = $derived(manifest.config?.goggles_font?.options ?? []);
  const maxKb = $derived(manifest.data?.goggles_pack?.max_kb ?? 512);
  let pick = $state<Record<Fc, string>>({ bf: "dji", inav: "dji" });
  let gfont = $state("dji");
  let working = $state("");
  let note = $state({ part: "", text: "" });
  let canvas = $state<Record<Fc, HTMLCanvasElement | undefined>>({ bf: undefined, inav: undefined });
  let previewNote = $state<Record<Fc, string>>({ bf: "", inav: "" });
  let gcanvas: HTMLCanvasElement | undefined = $state();
  let gpreviewNote = $state("");

  const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const fileOf = (fc: Fc) => manifest.data?.[FC[fc].slot]?.file ?? `osd_fonts-${fc}.dpf`;
  const atlasPath = (fc: Fc, name: string) => (name === "uploaded" ? dataPath(ID, fileOf(fc)) : `${ASSETS}/${fc}-${name}.dpf`);
  const isPreset = (name: string) => name !== "dji" && name !== "uploaded";

  // what the overlay will look like: the chosen file's HD atlas, read from the goggles and drawn
  // with the codes a flight sends (text, then the battery ladder)
  const SAMPLE = "ALT 32M  LQ 99  0.0V ";
  for (const fc of FCS) {
    $effect(() => {
      const g = app.g;
      const name = pick[fc];
      const el = canvas[fc];
      void app.configTick;
      if (!g || !el) return;
      let live = true;
      previewNote[fc] = "";
      if (name === "dji") {
        el.width = el.height = 0;
        previewNote[fc] = "DJI's own atlas: nothing is served.";
        return;
      }
      (async () => {
        const bytes = await g.readFile(atlasPath(fc, name));
        if (!bytes?.length) throw new Error(name === "uploaded" ? "nothing uploaded yet" : "not on the goggles");
        const [sheet] = readSheets(bytes, ATLASES[fc][0].name);
        if (!sheet) throw new Error(`no ${ATLASES[fc][0].name} in the file`);
        const codes = [...SAMPLE].map((ch) => ch.charCodeAt(0));
        for (let k = 0; k < 7; k++) codes.push(FC[fc].battery + k);
        if (live) drawRow(el, sheet, codes);
      })().catch((e) => { if (live) { el.width = el.height = 0; previewNote[fc] = `no preview: ${errText(e)}`; } });
      return () => { live = false; };
    });
  }

  // the goggles' readouts: the chosen atlas, read back from the goggles and drawn with the 32 px face
  const GSAMPLE = "15.2V 99% 12:34 RC 9 Mbps";
  $effect(() => {
    const g = app.g;
    const name = gfont;
    void app.configTick;
    if (!g || !gcanvas) return;
    let live = true;
    gpreviewNote = "";
    if (name === "dji") {
      gcanvas.width = gcanvas.height = 0;
      gpreviewNote = "DJI's own typeface: nothing is served.";
      return;
    }
    (async () => {
      const bytes = await g.readFile(name === "uploaded" ? dataPath(ID, OFA) : `${ASSETS}/goggles-${name}.ofa`);
      if (!bytes?.length) throw new Error(name === "uploaded" ? "nothing uploaded yet" : "not on the goggles");
      if (live) drawSample(gcanvas!, bytes, 2, GSAMPLE);
    })().catch((e) => { if (live) { gcanvas!.width = gcanvas!.height = 0; gpreviewNote = `no preview: ${errText(e)}`; } });
    return () => { live = false; };
  });

  $effect(() => {
    const g = app.g;
    void app.configTick;
    if (!g) return;
    g.getConfig(ID).then((c) => {
      for (const fc of FCS) pick[fc] = c[FC[fc].key] ?? String(manifest.config?.[FC[fc].key]?.default ?? "dji");
      gfont = c.goggles_font ?? String(manifest.config?.goggles_font?.default ?? "dji");
    }, () => {});
  });

  async function set(key: string, value: string) {
    if (!app.g) return;
    await app.setConfig(ID, { [key]: value });
    if (app.error) return;
    const fc = FCS.find((f) => FC[f].key === key);
    if (fc) pick[fc] = value; else gfont = value;
  }

  /** A font sheet in this flight controller's code map: Betaflight's has 256 glyphs, INAV's 512. */
  function sheetFor(fc: Fc, grid: CellGrid, name: string): CellGrid {
    if (fc === "inav" && grid.count < 512) throw new Error(`${name} has ${grid.count} glyphs; an INAV font has 512 (is it a Betaflight font?)`);
    if (fc === "bf" && grid.count > 256 && grid.format === "mcm") throw new Error(`${name} has ${grid.count} glyphs, INAV's layout; use it for the INAV overlay`);
    return grid;
  }

  /** A file for `fc`'s two atlases from what was picked: a font sheet becomes all of it; a font
   *  file's ASCII cells go over the symbols of the preset chosen now (the canvas's own set when
   *  that is dji or uploaded); a .dpf is checked and sent as it is. */
  async function atlasFile(fc: Fc, file: File): Promise<Uint8Array> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const inav = fc === "inav";
    if (/\.dpf$/i.test(file.name)) {
      const names = readSheets(bytes).map((s) => `${s.name} ${s.w}x${s.h}`);
      const want = ATLASES[fc].map((a) => `${a.name} ${a.cw * 16}x${a.ch * a.rows}`);
      if (names.join() !== want.join()) throw new Error(`${file.name} holds ${names.join(", ")}; the ${FC[fc].title} needs ${want.join(", ")}`);
      return bytes;
    }
    if (/\.mcm$/i.test(file.name)) return buildFcFile(fc, gridGlyphs(sheetFor(fc, decodeMcm(bytes), file.name), inav));
    if (/\.png$/i.test(file.name)) return buildFcFile(fc, gridGlyphs(sheetFor(fc, decodeSheetPng(bytes), file.name), inav));
    const from = isPreset(pick[fc]) ? pick[fc] : FC[fc].native;
    const preset = await app.g!.readFile(atlasPath(fc, from));
    if (!preset?.length) throw new Error(`the ${from} preset is not on the goggles`);
    return buildFcFile(fc, sheetGlyphs(readSheets(preset), inav), ttfGlyphs(await loadFontFace(file)));
  }

  /** The overlay of one flight controller: the file is converted, uploaded and chosen; live. */
  async function convertOverlay(fc: Fc, file: File) {
    const out = await atlasFile(fc, file);
    const slot = manifest.data?.[FC[fc].slot];
    const limit = slot?.max_kb ?? 512;
    if (out.length > limit * 1024) throw new Error(`the converted font is ${(out.length / 1024).toFixed(0)} KB, more than the ${limit} KB this slot takes`);
    await app.setData(ID, fileOf(fc), out);
    if (app.error) return;
    await set(FC[fc].key, "uploaded");      // also when chosen already, as the re-upload fix (#60) was validated
    note = { part: fc, text: `${file.name}: ${(out.length / 1024).toFixed(0)} KB written to the goggles.` };
  }

  /** The readouts' typeface: a font file is converted, an .ofa is sent as it is. The mod reads the
   *  atlas when the UI starts: choosing `uploaded` reloads the UI, and so does a new file when it
   *  is already chosen. */
  async function convertGoggles(file: File) {
    let atlas: Uint8Array;
    if (/\.ofa$/i.test(file.name)) {
      atlas = new Uint8Array(await file.arrayBuffer());
      if (!ofaGlyphs(atlas)) throw new Error(`${file.name} is not an .ofa atlas`);
    } else {
      atlas = buildOfa(fontToFaces(await loadFontFace(file)));
    }
    if (atlas.length > maxKb * 1024) throw new Error(`the atlas is ${(atlas.length / 1024).toFixed(0)} KB, more than ${maxKb} KB`);
    await app.setData(ID, OFA, atlas);
    if (app.error) return;
    if (gfont !== "uploaded") await set("goggles_font", "uploaded");
    else if (app.status?.session.running) await app.restart();
    if (app.error) return;
    note = { part: "goggles", text: `${file.name}: ${ofaGlyphs(atlas)![0]} glyphs, ${(atlas.length / 1024).toFixed(0)} KB on the goggles.` };
  }

  async function picked(el: HTMLInputElement, part: Fc | "goggles") {
    const f = el.files?.[0];
    el.value = "";
    if (!f || !app.g) return;
    working = part;
    note = { part: "", text: "" };
    try {
      await (part === "goggles" ? convertGoggles(f) : convertOverlay(part, f));
    } catch (e) {
      app.error = errText(e);
    } finally {
      working = "";
    }
  }
</script>

<div class="stack fields">
  {#each FCS as fc (fc)}
    <h4>{FC[fc].title}</h4>
    <div class="field">
      <span class="small">Preview</span>
      <canvas bind:this={canvas[fc]} class="preview" aria-label="Preview of the {FC[fc].title} font"></canvas>
      {#if previewNote[fc]}<span class="small muted">{previewNote[fc]}</span>{/if}
    </div>
    <div class="field">
      <label class="small">Font
        <select value={pick[fc]} onchange={(e) => set(FC[fc].key, e.currentTarget.value)} disabled={!!app.busy}>
          {#each manifest.config?.[FC[fc].key]?.options ?? [] as o (o)}<option value={o}>{o}</option>{/each}
        </select></label>
      <span class="small muted">{manifest.config?.[FC[fc].key]?.help}</span>
    </div>
    <div class="field">
      <label class="small">Your own font (.png sheet, .mcm, .ttf, .otf)
        <input type="file" accept=".png,.mcm,.ttf,.otf,.dpf,image/png,font/ttf,font/otf,application/octet-stream" onchange={(e) => picked(e.currentTarget, fc)} disabled={!!working || !!app.busy} /></label>
      <span class="small muted">
        Converted here into the goggles' own atlases and chosen as <code>uploaded</code>. A font sheet
        (msp-osd / Walksnail PNG, MAX7456 .mcm) brings its own symbols, in colour; a .mcm keeps its
        black outline. A .ttf/.otf gives the letters only: its symbols are those of the font chosen
        above ({FC[fc].native} while that is dji or uploaded).
      </span>
      {#if working === fc}<span class="small">Converting…</span>{/if}
      {#if note.part === fc}<span class="small muted">{note.text}</span>{/if}
    </div>
  {/each}

  <h4>Goggles' own readouts</h4>
  <div class="field">
    <span class="small">Preview</span>
    <canvas bind:this={gcanvas} class="preview" aria-label="Preview of the goggles' OSD typeface"></canvas>
    {#if gpreviewNote}<span class="small muted">{gpreviewNote}</span>{/if}
  </div>
  <div class="field">
    <label class="small">Typeface
      <select value={gfont} onchange={(e) => set("goggles_font", e.currentTarget.value)} disabled={!!app.busy}>
        {#each gfonts as o (o)}<option value={o}>{o}</option>{/each}
      </select></label>
    <span class="small muted">{manifest.config?.goggles_font?.help}</span>
  </div>
  <div class="field">
    <label class="small">Your own typeface (.ttf, .otf or .ofa)
      <input type="file" accept=".ttf,.otf,.ofa,font/ttf,font/otf,application/octet-stream" onchange={(e) => picked(e.currentTarget, "goggles")} disabled={!!working || !!app.busy} /></label>
    <span class="small muted">
      A font file is converted here into an atlas for the four OSD sizes and chosen as
      <code>uploaded</code>; the goggles' UI reloads to pick it up. Only the letters change: the
      spacing stays DJI's, and so do the OSD's icons.
    </span>
    {#if working === "goggles"}<span class="small">Converting…</span>{/if}
    {#if note.part === "goggles"}<span class="small muted">{note.text}</span>{/if}
  </div>
</div>

<style>
  .preview { max-width: 100%; border-radius: var(--r-sm); border: 1px solid var(--line); }
  .fields { gap: 14px; }
  .field { display: grid; gap: 4px; max-width: 460px; }
  h4 { margin: 4px 0 0; font-size: 0.95em; }
  label.small { display: grid; gap: 5px; font-weight: 560; }
</style>
