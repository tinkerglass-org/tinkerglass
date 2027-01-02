<script lang="ts">
  // Reboot or switch off the goggles, each after a confirmation.
  import { app } from "#web/app.svelte.ts";
  import Icon from "./Icon.svelte";

  /** the power action waiting for its confirmation */
  let confirm = $state<"reboot" | "off" | null>(null);
</script>

{#if app.g && app.status?.session.running}
  <div class="setting">
    <div class="text"><h3>Power</h3>
      <p>As with the power button: tinkerglass stops on the way.</p></div>
    <div class="row">
      <button onclick={() => (confirm = "reboot")} disabled={!!app.busy}><Icon name="reboot" size={18} /> Reboot</button>
      <button onclick={() => (confirm = "off")} disabled={!!app.busy}><Icon name="power" size={18} /> Power off</button>
    </div>
  </div>
  {#if confirm}
    <div class="note warn">
      <Icon name={confirm === "off" ? "power" : "reboot"} />
      <strong>{confirm === "off" ? "Switch the goggles off?" : "Reboot the goggles?"}</strong>
      <span>{confirm === "off"
        ? "They switch off as with the power button. The connection drops; the power button turns them on again, with the mods as they are."
        : "They restart with the mods as they are now (about a minute). The connection drops in the meantime; this page picks them up again by itself."}</span>
      <div class="row">
        <button class="primary" disabled={!!app.busy}
          onclick={() => { const c = confirm; confirm = null; if (c === "off") app.powerOff(); else app.reboot(); }}>
          {confirm === "off" ? "Switch off now" : "Reboot now"}</button>
        <button class="ghost" onclick={() => (confirm = null)}>Cancel</button>
      </div>
    </div>
  {/if}
{/if}
