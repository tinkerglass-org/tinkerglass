<script lang="ts">
  // The tinkerglass menu as the goggles show it, in some of the Themes mod's looks.
  import { resolve } from "$app/paths";
  import tinkerglass from "../home/menu-tinkerglass.webp";
  import ember from "../home/menu-ember.webp";
  import neon from "../home/menu-neon.webp";
  import windows98 from "../home/menu-windows-98.webp";
  import windowsXp from "../home/menu-windows-xp.webp";
  import templeos from "../home/menu-templeos.webp";

  const THEMES = [
    { name: "Tinkerglass", colors: ["#5fd4c4", "#0b1315"], image: tinkerglass },
    { name: "Ember", colors: ["#ffb078", "#302019"], image: ember },
    { name: "Neon", colors: ["#18ff62", "#102b1a"], image: neon },
    { name: "Windows 98", colors: ["#a9c4ff", "#3a3a3a"], image: windows98 },
    { name: "Windows XP", colors: ["#7db2ff", "#1a2440"], image: windowsXp },
    { name: "TempleOS", colors: ["#ffff55", "#0000aa"], image: templeos },
  ];
  let theme = $state.raw(THEMES[0]);
</script>

<div class="menu">
  <div class="text">
    <h2>The menu in your goggles</h2>
    <p class="lead">All your mods are in one menu. See what's running, change settings and stop tinkerglass without taking the goggles off.</p>
    <p class="try" id="menu-themes">Try a theme</p>
    <div class="themes" role="group" aria-labelledby="menu-themes">
      {#each THEMES as t (t.name)}
        <button type="button" aria-pressed={t === theme} onclick={() => (theme = t)}>
          <span class="dots" aria-hidden="true">{#each t.colors as color (color)}<i style:background={color}></i>{/each}</span>{t.name}
        </button>
      {/each}
    </div>
    <p class="muted">These and more come with the
      <a href={resolve("/mod/[host]/[owner]/[repo]", { host: "github.com", owner: "tinkerglass-org", repo: "tinkerglass-mod-themes" })}>Themes mod</a> by stv0g.</p>
  </div>
  <div class="shot"><img src={theme.image} width="977" height="736" loading="lazy"
    alt="Home page of the tinkerglass menu in the goggles, {theme.name} theme: Home, Mods, Logs and System on the left, running mods on the right" /></div>
</div>

<style>
  .menu { display: grid; grid-template-columns: minmax(0, 4.4fr) minmax(0, 7.6fr); gap: 40px 64px; align-items: center; }
  .text { display: grid; }
  .lead { margin-top: 20px; }
  .try { margin: 28px 0 10px; font-weight: 650; }
  .themes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-bottom: 20px; }
  button { justify-content: flex-start; gap: 10px; min-height: 48px; padding: 0 12px; font-size: 15px; }
  button[aria-pressed="true"] { border-color: var(--accent); background: var(--accent-soft); color: var(--ink); box-shadow: inset 0 0 0 1px var(--accent); }
  .dots { display: flex; flex: none; width: 30px; height: 20px; border-radius: 5px; overflow: hidden; box-shadow: 0 0 0 1px rgb(128 150 152 / 0.45); }
  .dots i { flex: 1; }
  .shot { border-radius: 16px; overflow: hidden; background: #0b1315; box-shadow: var(--home-shadow), 0 0 0 1px var(--line-strong); }
  .shot img { display: block; width: 100%; height: auto; }
  @media (max-width: 960px) { .menu { grid-template-columns: minmax(0, 1fr); } }
  @media (max-width: 640px) { .shot { border-radius: 10px; } }
</style>
