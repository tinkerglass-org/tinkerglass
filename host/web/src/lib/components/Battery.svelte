<script lang="ts">
  // The goggles' battery as a small icon with its level: the icon fills with it, a bolt shows it charges. The details are in its tooltip.
  let { soc, charging = false, celsius }: { soc: number; charging?: boolean; celsius?: number } = $props();
  const low = $derived(soc <= 15 && !charging);
  const text = $derived(`Battery ${soc}%${charging ? ", charging" : ""}${celsius === undefined ? "" : `, ${celsius.toFixed(1)} °C`}`);
  const width = $derived(Math.max(0, Math.min(100, soc)) / 100 * 13);
</script>

<span class="battery" class:low title={text}>
  <svg role="img" aria-label={text} viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" >
    <rect x="2.5" y="7" width="16" height="10" rx="2.2" />
    <path d="M21 10.5v3" stroke-linecap="round" />
    <rect x="4.5" y="9" width={width} height="6" rx="0.8" fill="currentColor" stroke="none" />
    {#if charging}<path d="M11.5 5.5L8 12h4l-1 6.5 4.5-7h-4z" fill="var(--surface)" stroke="currentColor" stroke-width="1.2" />{/if}
  </svg>
  <span>{soc}%</span>
</span>

<style>
  .battery { display: inline-flex; align-items: center; gap: 4px; color: var(--muted); }
  .low { color: var(--warn); }
</style>
