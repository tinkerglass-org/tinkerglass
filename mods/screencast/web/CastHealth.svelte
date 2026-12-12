<script lang="ts">
  // The health of a running Screen Cast: state, rates, frame sizes, drops, latency, and what the
  // bridge on the goggles counts. Drawn from a Snapshot (health.ts); the panel refreshes it.
  import { PIXFMT } from "./wire.ts";
  import type { Snapshot } from "./health.ts";
  import Icon from "#web/components/Icon.svelte";

  let { snap }: { snap: Snapshot } = $props();

  const kb = (n: number) => `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  const ms = (n: number | null | undefined) => (n == null ? "–" : `${n.toFixed(0)} ms`);
  const tone = $derived({ connecting: "accent", waiting: "warn", live: "ok", stalled: "bad", ended: "idle" }[snap.state]);
  const n = $derived(snap.now);
  const b = $derived(snap.bridge);

  function path(v: number[], max: number): string {
    if (v.length < 2) return "";
    const top = Math.max(max, 1e-9);
    return v.map((y, i) => `${((i / (v.length - 1)) * 120).toFixed(1)},${(24 - Math.min(y / top, 1) * 22 - 1).toFixed(1)}`).join(" ");
  }
</script>

<details class="health" aria-label="Stream health">
  <summary>
    <span class="chevron"><Icon name="chevron" size={16} /></span>
    <span class="pill {tone}">{snap.state[0].toUpperCase() + snap.state.slice(1)}</span>
    <span class="small mono overview" title="Shown frames per second, video bitrate and latency">
      {#if n}{n.shownFps.toFixed(1)} fps · {n.mbps.toFixed(1)} Mbit/s · Latency {ms(n.shownMs ?? n.linkMs)}{:else}Waiting for statistics{/if}
    </span>
  </summary>
  <div class="stats">
    {#if snap.detail || snap.info}
      <div class="row">
        {#if snap.detail}<span class="small muted">{snap.detail}</span>{/if}
        {#if snap.info}
          <span class="small mono muted">{snap.info.w}×{snap.info.h}{snap.info.pixfmt === PIXFMT.H264 ? " H.264" : " NV12"}</span>
        {/if}
      </div>
    {/if}
    <dl class="grid small">
      <div><dt>Received</dt><dd class="mono">{n ? `${n.fps.toFixed(1)} fps` : "–"}</dd></div>
      <div><dt>Shown</dt><dd class="mono">{n ? `${n.shownFps.toFixed(1)} fps` : "–"}</dd></div>
      <div><dt>Video</dt><dd class="mono">{n ? `${n.mbps.toFixed(1)} Mbit/s` : "–"}</dd></div>
      <div><dt>USB</dt><dd class="mono">{n ? `${n.usbMbps.toFixed(1)} Mbit/s` : "–"}</dd></div>
      <div><dt>Frame min/avg/max</dt><dd class="mono">{n && n.fps ? `${kb(n.minBytes)} / ${kb(n.avgBytes)} / ${kb(n.maxBytes)}` : "–"}</dd></div>
      <div><dt>Key frame every</dt><dd class="mono">{n?.keyEvery != null ? `${n.keyEvery.toFixed(0)} frames` : "–"}</dd></div>
      <div><dt>Dropped</dt><dd class="mono">{b ? `${b.dropped} at the goggles` : "–"}{n && n.skipped ? `, ${n.skipped} here` : ""}</dd></div>
      <div><dt>Decoder queue</dt><dd class="mono">{snap.decodeQueue}</dd></div>
      <div><dt title="The bridge's time stamp to the picture on this page; encoder and display not included">Latency</dt><dd class="mono">{ms(n?.shownMs ?? n?.linkMs)}</dd></div>
      <div><dt>USB round trip</dt><dd class="mono">{ms(snap.rttMs)}</dd></div>
      <div><dt>Last frame</dt><dd class="mono">{snap.sinceFrameMs == null ? "–" : `${(snap.sinceFrameMs / 1000).toFixed(1)} s ago`}</dd></div>
      <div><dt>Bridge</dt><dd class="mono">{b ? `${b.inFrames} in, ${b.sent} sent, ${b.queue} queued` : "–"}</dd></div>
    </dl>
    <div class="spark">
      <figure>
        <svg viewBox="0 0 120 24" preserveAspectRatio="none" role="img" aria-label="Frames per second, last minute"><polyline points={path(snap.fpsHistory, Math.max(60, ...snap.fpsHistory))} /></svg>
        <figcaption class="small muted">Frames per second</figcaption>
      </figure>
      <figure>
        <svg viewBox="0 0 120 24" preserveAspectRatio="none" role="img" aria-label="Mbit/s, last minute"><polyline points={path(snap.mbpsHistory, Math.max(5, ...snap.mbpsHistory))} /></svg>
        <figcaption class="small muted">Mbit/s</figcaption>
      </figure>
    </div>
  </div>
</details>

<style>
  .health { min-width: 0; padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--surface); }
  summary { display: flex; align-items: center; gap: 10px; list-style: none; }
  summary::-webkit-details-marker { display: none; }
  .chevron { display: flex; flex: none; }
  .health[open] .chevron { transform: rotate(90deg); }
  .overview { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .stats { display: grid; gap: 10px; margin-top: 10px; }
  dl { margin: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 6px 16px; }
  dl > div { display: grid; gap: 0; }
  dt { color: var(--muted); font-size: 12.5px; }
  dd { margin: 0; }
  .spark { display: flex; flex-wrap: wrap; gap: 16px; }
  figure { margin: 0; display: grid; gap: 2px; width: 160px; }
  svg { width: 100%; height: 34px; background: var(--surface-2); border-radius: 6px; }
  polyline { fill: none; stroke: var(--accent); stroke-width: 1.5; vector-effect: non-scaling-stroke; }
</style>
