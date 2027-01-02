<script lang="ts">
  // One row of a settings page: a title, a description if it helps, and the controls that belong to it (buttons,
  // switches, dropdowns, inputs, a slider). The rows of every tab of My goggles and of a mod's settings use it, so they look
  // alike; a rule lies between two rows.
  import type { Snippet } from "svelte";

  let { title, description, labelFor, error, stacked = false, children }: {
    title: string;
    /** plain text, or paragraphs (`<p>`) when it needs markup */
    description?: string | Snippet;
    /** the control the title names, for a label; without one the title is a heading */
    labelFor?: string;
    /** why the value was not taken, under the description */
    error?: string;
    /** the controls lie under the text, across the row: a list, a picture, a terminal */
    stacked?: boolean;
    children?: Snippet;
  } = $props();
</script>

<div class="row" class:stacked>
  <div class="text">
    {#if labelFor}<label for={labelFor}>{title}</label>{:else}<h3>{title}</h3>{/if}
    {#if typeof description === "string"}<p>{description}</p>{:else if description}{@render description()}{/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
  </div>
  {#if children}<div class="controls">{@render children()}</div>{/if}
</div>

<style>
  .row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 28px; min-width: 0; padding: 18px 0; border-top: 1px solid var(--line); }
  .text { flex: 1 1 240px; min-width: 0; }
  h3, label { display: block; font-size: 16px; font-weight: 700; line-height: 1.5; letter-spacing: normal; }
  .text :global(p) { max-width: 60ch; margin-top: 2px; color: var(--muted); font-size: 14px; line-height: 1.45; }
  .text :global(p.error) { color: var(--bad); }
  .controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 10px; min-width: 0; }
  .controls > :global(:is(button, .btn)) { padding: 0 14px; }
  .controls > :global(:is(select, input:not([type="checkbox"], [type="file"]), .range, .password)) { width: 240px; max-width: 100%; min-width: 0; }
  .stacked { align-items: stretch; }
  .stacked .controls { display: grid; flex: 1 1 100%; justify-content: stretch; gap: 16px; }
  .stacked .controls > :global(*) { flex: none; }
</style>
