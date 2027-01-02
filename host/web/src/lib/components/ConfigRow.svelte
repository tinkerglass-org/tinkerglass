<script lang="ts">
  // The row for one setting a manifest declares (`config`), with the control its type asks for. The settings of a mod and
  // those of the Network module show through it.
  import type { ConfigField } from "#core/mod/manifest.ts";
  import PasswordInput from "./PasswordInput.svelte";
  import SettingRow from "./SettingRow.svelte";

  let { id, field, value, onedit, password = false, error }: {
    /** the control's ID, for its label */
    id: string;
    field: ConfigField;
    value: boolean | string | number | undefined;
    /** `commit` false: still being typed or dragged */
    onedit: (value: boolean | string | number, commit?: boolean) => void;
    /** a text that is a password, besides one the manifest calls `secret` */
    password?: boolean;
    error?: string;
  } = $props();
  const shown = $derived(value ?? field.default);
</script>

<SettingRow title={field.label} description={field.help} labelFor={id} {error}>
  {#if field.type === "bool"}
    <span class="switch"><input type="checkbox" role="switch" {id} checked={!!value} onchange={(e) => onedit(e.currentTarget.checked)} /></span>
  {:else if field.type === "enum"}
    <select {id} value={String(shown)} onchange={(e) => onedit(e.currentTarget.value)}>
      {#each field.options ?? [] as option (option)}<option>{option}</option>{/each}
    </select>
  {:else if field.type === "int"}
    <span class="range">
      <input {id} type="range" min={field.min ?? 0} max={field.max ?? 100} step={field.step ?? 1}
        value={Number(shown)} oninput={(e) => onedit(Number(e.currentTarget.value), false)}
        onchange={(e) => onedit(Number(e.currentTarget.value))} />
      <output for={id}>{shown}{field.unit ?? ""}</output></span>
  {:else if field.secret || password}
    <PasswordInput {id} value={String(shown)} invalid={!!error} oninput={(v) => onedit(v, false)} onchange={(v) => onedit(v)} />
  {:else}
    <input {id} type="text" autocomplete="off" value={String(shown)}
      aria-invalid={error ? "true" : undefined}
      oninput={(e) => onedit(e.currentTarget.value, false)} onchange={(e) => onedit(e.currentTarget.value)} />
  {/if}
</SettingRow>

<style>
  .range { display: flex; align-items: center; gap: 12px; }
  .range input { flex: 1; min-width: 0; height: 44px; }
  output { flex: none; min-width: 48px; text-align: right; font-weight: 650; font-variant-numeric: tabular-nums; }
</style>
