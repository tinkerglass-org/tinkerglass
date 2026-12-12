<script module lang="ts">
  import contract from "../contract.json" with { type: "json" };
  export const handles = contract.theme.roles;
</script>

<script lang="ts">
  import { settingShown, type ConfigValue, type Manifest } from "#core/mod/manifest.ts";

  let { manifest, values = {}, onedit }: {
    manifest: Manifest;
    values?: Record<string, ConfigValue>;
    onedit?: (key: string, value: ConfigValue, commit?: boolean) => void;
  } = $props();
  const { theme } = contract;
  const palettes = Object.fromEntries(Object.entries(theme)
    .filter((entry): entry is [string, number[]] => typeof entry[1][0] === "number"));
  const swatches = ["accent", "card", "card_edge", "selection", "text"];
  const hex = (palette: number[], role: string) =>
    `#${(palette[theme.roles.indexOf(role)] & 0xffffff).toString(16).padStart(6, "0")}`;
  const rgbPattern = /^#[\da-f]{6}$/i;
  const configuredColor = (role: string) =>
    String(values[role] ?? manifest.config?.[role]?.default ?? hex(theme.tinkerglass, role));
  let lastValid = $state(Object.fromEntries(theme.roles.map((role) => [role,
    rgbPattern.test(configuredColor(role)) ? configuredColor(role) : hex(theme.tinkerglass, role)])));
  $effect(() => {
    for (const role of theme.roles) {
      const value = configuredColor(role);
      if (rgbPattern.test(value)) lastValid[role] = value;
    }
  });
  const invalidRoles = $derived(theme.roles.filter((role) => !rgbPattern.test(configuredColor(role))));
  const custom = $derived(theme.roles.map((role, i) => {
    const value = configuredColor(role);
    return (theme.tinkerglass[i] & 0xff000000) |
      Number.parseInt((rgbPattern.test(value) ? value : lastValid[role]).slice(1), 16);
  }));
  const name = $derived(String(values.palette ?? manifest.config?.palette.default));
  const palette = $derived(name === "Custom" ? custom : palettes[name === "Original" ? "tinkerglass" : name.toLowerCase()]);
</script>

<section class="stack" aria-label="Theme preview">
  <article class="scheme" data-theme={name}
    style:--card={hex(palette, "card")} style:--edge={hex(palette, "card_edge")}
    style:--rail={hex(palette, "rail")} style:--selection={hex(palette, "selection")}
    style:--text={hex(palette, "text")} style:--muted={hex(palette, "muted")}
    style:--accent={hex(palette, "accent")} style:--ink={hex(palette, "accent_ink")}>
    <div class="mini" aria-hidden="true">
      <div class="rail"><span class="active">Home</span><span>Settings</span></div>
      <div class="pane"><strong>tinkerglass</strong><span class="selected">Theme</span><span>Menu preview</span></div>
    </div>
    <div class="name"><strong>{name}</strong>
      {#if name === manifest.config?.palette.default}<span class="small muted">Default</span>{/if}
    </div>
    <div class="swatches">
      {#each swatches as role (role)}
        <span class="swatch" style:background={hex(palette, role)}
          title="{role.replaceAll("_", " ")}: {hex(palette, role)}"></span>
      {/each}
    </div>
    {#if name === "Original"}<span class="small muted">Original console; DJI unchanged.</span>{/if}
  </article>
  {#if manifest.config?.card && settingShown(manifest.config, manifest.config.card, values)}
    <fieldset class="custom">
      <legend>Custom colors</legend>
      <p class="small muted">RGB colors; existing transparency is preserved. Warning and status colors stay unchanged.</p>
      {#if invalidRoles.length}
        <p class="small error" role="alert">Invalid RGB value for {invalidRoles.join(", ")}. Keeping last valid preview.</p>
      {/if}
      <div class="color-grid">
        {#each theme.roles as role (role)}
          <label class="small" for="themes-{role}">
            <span>{manifest.config[role].label}</span>
            <input id="themes-{role}" type="color" value={hex(custom, role)} disabled={!onedit}
              onchange={(e) => onedit?.(role, e.currentTarget.value)} />
            <code>{hex(custom, role)}</code>
          </label>
        {/each}
      </div>
    </fieldset>
  {/if}
  <p class="small muted">Choose Theme below. Settings auto-save and are shared with the goggles' Settings / Themes page. Choose Custom to edit individual colors here. Changes apply live, without restarting the UI.</p>
</section>

<style>
  .scheme { display: grid; align-content: start; gap: 8px; min-width: 0; }
  .mini { display: grid; grid-template-columns: 35% 1fr; min-height: 120px; overflow: hidden; border: 1px solid var(--edge); border-radius: 12px; background: var(--card); color: var(--text); font-size: 12px; }
  .rail, .pane { display: flex; flex-direction: column; gap: 8px; padding: 10px 8px; min-width: 0; }
  .rail { background: var(--rail); color: var(--muted); }
  .rail span, .selected { padding: 5px; border-radius: 5px; }
  .active { background: var(--accent); color: var(--ink); }
  .selected { background: var(--selection); border: 1px solid var(--accent); }
  .name { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
  .swatches { display: flex; gap: 5px; }
  .swatch { width: 22px; height: 22px; border: 1px solid var(--line); border-radius: 50%; }
  .custom { min-width: 0; border: 1px solid var(--line); border-radius: 12px; padding: 16px; }
  .custom legend { padding: 0 6px; font-weight: 600; }
  .error { color: #b42318; }
  .color-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; margin-top: 12px; }
  .color-grid label { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 4px 8px; }
  .color-grid code { color: var(--muted); font-size: 11px; }
  .color-grid input { width: 44px; height: 32px; padding: 2px; grid-column: 2; grid-row: span 2; }
</style>
