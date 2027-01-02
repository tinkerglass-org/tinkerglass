<script lang="ts">
  // The start page's Analog FPV picture with a working channel picker: some channels have a flight on them.
  import { resolve } from "$app/paths";
  import { CHANNELS } from "#web/home.ts";
  import Icon from "./Icon.svelte";
  import r5 from "../home/flight-r5.webp";
  import f4 from "../home/flight-f4.webp";
  import e1 from "../home/flight-e1.webp";
  import noise from "../home/static.webp";

  const FLIGHTS: Partial<Record<string, string>> = { R5: r5, F4: f4, E1: e1 };
  let chosen = $state("R5");
  let picture = $state(r5);   // stays behind the static, which is then over the last flight
  let tuning = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const channel = $derived(CHANNELS.find(({ id }) => id === chosen)!);
  const video = $derived(!!FLIGHTS[chosen] && !tuning);

  function tune(id: string) {
    clearTimeout(timer);
    chosen = id;
    picture = FLIGHTS[id] ?? picture;
    tuning = true;
    timer = setTimeout(() => (tuning = false), 420);
  }
  $effect(() => () => clearTimeout(timer));
</script>

<div class="stage">
  <div class="screen">
    <div class="view">
      <img src={picture} width="1584" height="970" alt="View from a small analog drone, about to fly through a gate in a living room" />
      {#if !video}<div class="noise" style:background-image="url({noise})"></div>{/if}
    </div>
    <div class="say">
      <h2>Analog FPV</h2>
      <p>Fly your analog quads with the goggles you already own. Their built-in radio receives the video, so you don't need a module.</p>
      <a href={resolve("/mod/[host]/[owner]/[repo]", { host: "github.com", owner: "tinkerglass-org", repo: "tinkerglass-mod-analog" })}>See Analog FPV <Icon name="arrow" size={18} /></a>
    </div>
  </div>
  <div class="tuner">
    <div class="now" role="status">
      <strong>{channel.id} · {channel.mhz} MHz</strong>
      <span class:video>{tuning ? "Tuning" : video ? "Video" : "No video"}</span>
    </div>
    <div class="channels" role="group" aria-label="Analog channels">
      {#each CHANNELS as { id } (id)}
        <button type="button" class:flight={FLIGHTS[id]} aria-pressed={id === chosen} onclick={() => tune(id)}>{id}</button>
      {/each}
    </div>
    <p>Pick a channel. The green dots have video.</p>
  </div>
</div>

<style>
  /* a picture of the goggles' screen: the same colours in both schemes */
  .stage { --dim: #a9bcbe; --teal: #5fd4c4; --live: #3ee08a; position: relative; padding-bottom: 44px; }
  .screen { position: relative; height: 640px; border-radius: 22px; overflow: hidden; background: #000; box-shadow: var(--home-shadow), 0 0 0 1px rgb(0 0 0 / 0.35); }
  .view { position: absolute; inset: 0; }
  img { display: block; width: 100%; height: 100%; object-fit: cover; }
  .noise { position: absolute; inset: 0; background-size: 1000px; animation: noise 0.9s steps(1) infinite; }
  @keyframes noise { 0% { background-position: 0 0; } 25% { background-position: -310px 130px; } 50% { background-position: 170px -220px; } 75% { background-position: -90px 300px; } }
  .say { position: absolute; inset: auto 0 0; padding: 150px 480px 36px 40px; color: #fff; background: linear-gradient(transparent, rgb(4 12 13 / 0.84) 46%, rgb(4 12 13 / 0.94)); }
  .say p { max-width: 60ch; margin-top: 10px; font-size: 18px; line-height: 1.5; text-wrap: pretty; }
  .say a { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; margin-top: 18px; color: #fff; font-size: 16px; font-weight: 650; }
  .tuner { position: absolute; right: 24px; bottom: 0; width: 408px; padding: 18px; border: 1px solid #2b4347; border-radius: 18px; background: #0e1a1d; color: #e2ecec;
    box-shadow: 0 2px 4px rgb(0 0 0 / 0.3), 0 30px 60px -10px rgb(0 0 0 / 0.6); }
  .now { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
  .now strong { font-size: 20px; letter-spacing: -0.01em; font-variant-numeric: tabular-nums; }
  .now span { font-size: 14px; font-weight: 620; color: #f2b74f; }
  .now .video { color: var(--live); }
  .channels { display: grid; grid-template-columns: repeat(8, minmax(0, 1fr)); gap: 5px; }
  button { position: relative; min-height: 44px; padding: 0; border-color: #20343a; border-radius: 8px; background: #15262a; color: var(--dim); font-size: 14px; }
  button:hover:not(:disabled) { border-color: var(--teal); color: #fff; }
  .flight { background: #173a34; color: #e2ecec; }
  .flight::after { content: ""; position: absolute; top: 5px; right: 5px; width: 6px; height: 6px; border-radius: 50%; background: var(--live); }
  button[aria-pressed="true"], button[aria-pressed="true"]:hover:not(:disabled) { border-color: var(--teal); background: var(--teal); color: #062320; }
  button[aria-pressed="true"]::after { background: #062320; }
  .tuner p { margin-top: 12px; font-size: 14px; color: var(--dim); }
  @media (max-width: 960px) {
    .stage { padding-bottom: 0; }
    .screen { height: auto; }
    .view { position: relative; aspect-ratio: 16 / 10; }
    .say { position: static; padding: 22px 20px 72px; background: #0e1a1d; }
    .tuner { position: relative; right: auto; width: auto; margin: -48px 10px 0; padding: 16px; }
  }
  @media (max-width: 640px) { .channels { gap: 4px; } button { font-size: 13px; } }
</style>
