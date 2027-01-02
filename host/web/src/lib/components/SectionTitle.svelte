<script lang="ts">
  // The small heading that names a group of settings in a My goggles tab.
  import type { Snippet } from "svelte";

  let { children }: { children: Snippet } = $props();
</script>

<h3 class="section-title">{@render children()}</h3>

<style>
  .section-title { color: var(--muted); font-size: 14px; font-weight: 700; }
</style>
