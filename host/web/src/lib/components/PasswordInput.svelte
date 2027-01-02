<script lang="ts">
  // A text input for a password: what is typed is hidden, and a button inside the field on the right shows it.
  import Icon from "./Icon.svelte";

  let { id, value, oninput, onchange, invalid = false }: {
    id?: string;
    value: string;
    oninput?: (value: string) => void;
    onchange?: (value: string) => void;
    invalid?: boolean;
  } = $props();
  let shown = $state(false);
</script>

<span class="password">
  <input {id} type={shown ? "text" : "password"} autocomplete="off" {value} aria-invalid={invalid ? "true" : undefined}
    oninput={(e) => oninput?.(e.currentTarget.value)} onchange={(e) => onchange?.(e.currentTarget.value)} />
  <button type="button" class="ghost" aria-label={shown ? "Hide the password" : "Show the password"} aria-pressed={shown}
    onclick={() => (shown = !shown)}><Icon name={shown ? "eye-off" : "eye"} size={18} /></button>
</span>

<style>
  .password { position: relative; display: flex; min-width: 0; }
  input { width: 100%; min-width: 0; padding-right: 44px; }
  button { position: absolute; top: 0; right: 0; bottom: 0; width: 44px; min-height: 0; padding: 0; border-radius: 0 var(--r-sm) var(--r-sm) 0; }
</style>
