<script lang="ts">
  import { resolve } from "$app/paths";
  import ModCatalog from "#web/components/ModCatalog.svelte";
  import { PREVIEW_PR } from "#web/site.ts";

  const found = import.meta.glob("../../../../../mods/*/mod.json", { eager: true, import: "default" });
  // a mod's card picture: the first image, by file name, in its screenshots/ folder
  const shots = import.meta.glob("../../../../../mods/*/screenshots/*.{png,jpg,webp}", { eager: true, query: "?url", import: "default" }) as Record<string, string>;
  const screenshots: Record<string, string> = {};
  for (const path of Object.keys(shots).sort()) {
    const id = path.split("/mods/")[1].split("/")[0];
    screenshots[id] ??= shots[path];
  }
</script>

<svelte:head><title>tinkerglass — mods</title></svelte:head>

<section class="wrap stack page">
  <h1>Mods</h1>
  <p class="muted">Every mod is built from this project's source and installed from the app. The display and menu services are part of every install.</p>
  <ModCatalog {found} {screenshots} showAlpha={PREVIEW_PR !== undefined} />
  <div><a class="btn primary" href={resolve("/app")}>Install from the app</a></div>
</section>

<style>
  .page { padding-block: 32px 40px; }
</style>
