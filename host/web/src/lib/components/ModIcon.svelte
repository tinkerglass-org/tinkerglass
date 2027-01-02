<script lang="ts">
  import type { Manifest } from "#core/mod/manifest.ts";
  import { app } from "#web/app.svelte.ts";
  import { modIcon, type IconSource } from "#web/mod-icons.ts";
  import Icon from "./Icon.svelte";

  let { manifest, source, size = 22 }: {
    manifest?: Manifest; source?: IconSource | null; size?: number;
  } = $props();
  let src = $state("");
  $effect(() => {
    const link = app.g?.link;
    let active = true, blob = "";
    src = "";
    void modIcon(manifest, source, link && ((path, limit) => link.readWhole(path, limit))).then((icon) => {
      if (!active || !icon) return;
      if (typeof icon === "string") src = icon;
      else {
        blob = URL.createObjectURL(new Blob([icon], { type: "image/png" }));
        src = blob;
      }
    }).catch(() => { /* An unavailable icon must not interrupt the list. */ });
    return () => { active = false; if (blob) URL.revokeObjectURL(blob); };
  });
</script>

{#if src}
  <img {src} alt="" width={size + 8} height={size + 8} loading="lazy" onerror={() => src = ""} />
{:else}
  <Icon name="puzzle" {size} />
{/if}

<style>
  /* The goggles' menu is dark, including when the site uses its light theme. */
  img { flex: none; object-fit: contain; border-radius: 24%; background: #19292e; }
</style>
