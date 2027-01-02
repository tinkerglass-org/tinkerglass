<script lang="ts">
  // core.network: what it is doing (the link, the addresses, the mDNS name), its two switches, and its
  // settings: the hotspot, the network to join and the mDNS name. Each setting is live: the goggles take
  // it up at once, so each is saved as soon as it is changed.
  import { onMount, untrack } from "svelte";
  import { app } from "#web/app.svelte.ts";
  import { parseConfig, settingShown, type ConfigField } from "#core/mod/manifest.ts";
  import { checkedEdit, formConfig, NETWORK_ID, NETWORK_MANIFEST } from "#core/network-settings.ts";
  import { failureText, LINK_ENTRY, MDNS_ENTRY } from "#core/network-state.ts";
  import Icon from "./Icon.svelte";
  import ConfigRow from "./ConfigRow.svelte";
  import SectionTitle from "./SectionTitle.svelte";
  import SettingRow from "./SettingRow.svelte";

  type Value = boolean | string | number;
  const config = NETWORK_MANIFEST.config!;
  const fields = Object.entries(config);
  /** the hostname is the mDNS name; every other setting is the Wi-Fi's */
  const MDNS_KEY = "hostname";
  const shownFields = $derived(fields.filter(([, f]) => settingShown(config, f, values)));
  let values = $state<Record<string, Value>>(parseConfig(NETWORK_MANIFEST, ""));
  let refused = $state<Record<string, string>>({});

  // read again when the settings changed anywhere (an event over the link) or after a refresh
  $effect(() => {
    const g = app.g;
    if (!g) return;
    void app.configTick;
    void app.status?.dir;
    let stale = false;
    g.getConfig(NETWORK_ID).then((c) => {
      if (stale) return;
      const fresh = parseConfig(NETWORK_MANIFEST, Object.entries(formConfig(c)).map(([k, v]) => `${k}=${v}`).join("\n"));
      untrack(() => { for (const k of Object.keys(refused)) fresh[k] = values[k]; });   // keep what was refused, as typed
      values = fresh;
    }, () => {});
    return () => { stale = true; };
  });

  // ---- what it is doing: the control link's Status.network, with the rest of the status ----
  const net = $derived(app.status?.network ?? null);
  // a switch just pressed, until the status shows it (or it has not within the bring-up's budget)
  type Pending = { on: boolean; at: number };
  let pending = $state<{ link?: Pending; mdns?: Pending }>({});
  const WAIT_MS = 100_000, FAIL_MS = 4_000, MDNS_MS = 10_000;

  // the goggles tell of a change of these files (a status event); this only asks again while a switch moves
  $effect(() => {
    const n = app.status?.network, now = Date.now();
    untrack(() => {
      const l = pending.link, m = pending.mdns;
      if (!n) return;
      if (l) {
        const here = l.on ? n.wifi.state === "up" : n.wifi.state === "down";
        if (here || now - l.at > WAIT_MS || (l.on && n.failure && n.wifi.state === "down" && now - l.at > FAIL_MS)) delete pending.link;
      }
      if (m && (n.mdns.running === m.on || now - m.at > MDNS_MS)) delete pending.mdns;
    });
  });
  onMount(() => {
    let timer: ReturnType<typeof setTimeout>, live = true;
    const tick = async () => {
      if (!live) return;
      const moving = net?.wifi.state === "starting" || net?.wifi.state === "stopping" || pending.link || pending.mdns;
      if (moving && !document.hidden && !app.busy) await app.refresh().catch(() => {});
      timer = setTimeout(tick, 1000);
    };
    void tick();
    return () => { live = false; clearTimeout(timer); };
  });

  // ap_psk is no `secret` in the manifest: the goggles show it, to be typed into a phone; here it is hidden like the other
  const isPassword = (key: string, secret?: boolean) => !!secret || key === "ap_psk";

  const running = $derived(!!app.status?.session.running);
  const linkOn = $derived(pending.link ? pending.link.on : net?.wifi.state === "starting" || net?.wifi.state === "up");
  const mdnsOn = $derived(pending.mdns ? pending.mdns.on : !!net?.mdns.running);
  async function turn(which: "link" | "mdns", on: boolean) {
    pending[which] = { on, at: Date.now() };
    const ok = await app.setNetworkSwitch(which === "link" ? LINK_ENTRY : MDNS_ENTRY, on);
    if (!ok) delete pending[which];
    else void app.refresh().catch(() => {});
  }

  const BANDS: Record<string, string> = { both: "2.4 and 5 GHz", "5low": "5 GHz", "5": "5 GHz", "24": "2.4 GHz" };
  const reading = $derived.by(() => {
    const w = net?.wifi;
    if (!w || w.state === "down") return { tone: "idle", text: "Off" };
    if (w.state === "starting") return { tone: "warn", text: w.mode === "hotspot" ? "Starting the hotspot…" : "Joining…" };
    if (w.state === "stopping") return { tone: "warn", text: "Turning off…" };
    return { tone: "ok", text: `${w.mode === "hotspot" ? "Hotspot" : "Joined"}: ${w.ssid}` };
  });

  // a value the program would refuse is not sent: the goggles keep the last good one
  const edit = (key: string, v: Value, commit = true) => {
    values[key] = v;
    if (!commit) return;
    const checked = checkedEdit(key, v);
    if ("refused" in checked) { refused[key] = checked.refused; return; }
    delete refused[key];
    void app.setConfig(NETWORK_ID, checked.send);
  };
</script>

{#snippet setting(key: string, f: ConfigField)}
  <ConfigRow id="network-{key}" field={f} value={values[key]} onedit={(v, commit) => edit(key, v, commit)}
    password={isPassword(key, f.secret)} error={refused[key] ? `Not saved: ${refused[key]}` : undefined} />
{/snippet}

{#snippet linkNote()}
  <p>{values.mode === "join" ? "Joins the Wi-Fi network below, or leaves it." : "Starts the hotspot, or stops it."}</p>
  {#if !running}<p>Start the mods to use the switches.</p>{/if}
{/snippet}

<div class="card net">
  <header>
    <h2>Network</h2>
    <p class="muted">The goggles' hotspot, Wi-Fi and mDNS name</p>
  </header>

  <SettingRow title="Status" stacked
    description="The goggles host a Wi-Fi hotspot or join a Wi-Fi network, and answer to a name (mDNS). Setting changes apply and save to the goggles at once; the switches work as More → Network does on the goggles.">
    <div class="facts" aria-live="polite">
      <div><span class="k">Wi-Fi</span><span class="v"><span class="pill {reading.tone}">{reading.text}</span>
        {#if net?.wifi.state === "up" && net.wifi.mode === "join"}<span class="small muted">{BANDS[net.wifi.band] ?? ""}</span>{/if}</span></div>
      <div><span class="k">IP address</span><span class="v">
        {#each net?.addresses ?? [] as a (a.address)}<span class="mono">{a.address}</span><span class="small muted">{a.interface}</span>{:else}<span class="muted">none</span>{/each}</span></div>
      <div><span class="k">mDNS name</span><span class="v">
        {#if net?.mdns.running && net.mdns.hostname}<span class="mono">{net.mdns.hostname}</span>
        {:else if net?.mdns.running}<span class="muted">no name set</span>{:else}<span class="muted">off</span>{/if}</span></div>
      {#if net?.wifi.state === "up" && net.wifi.mode === "hotspot"}
        <div><span class="k">Devices</span><span class="v">{#if net.devices.length}{#each net.devices as d (d.address)}<span class="mono">{d.address}</span>{#if d.name}<span class="small muted">{d.name}</span>{/if}{/each}{:else}<span class="muted">none yet</span>{/if}</span></div>
      {/if}
    </div>
  </SettingRow>
  {#if net?.failure}
    {@const failed = failureText(net.failure)}
    <div class="note warn"><Icon name="alert" /><strong>{failed.title}.</strong> <span>{failed.text}</span></div>
  {/if}

  <SectionTitle>Wi-Fi</SectionTitle>
  <SettingRow title="Enable" description={linkNote}>
    <span class="switch"><input type="checkbox" role="switch" aria-label="Enable Wi-Fi" checked={linkOn} disabled={!!app.busy || !running || !!pending.link}
      onchange={(e) => turn("link", e.currentTarget.checked)} /></span>
  </SettingRow>
  {#each shownFields.filter(([key]) => key !== MDNS_KEY) as [key, f] (key)}
    {@render setting(key, f)}
  {/each}

  <SectionTitle>mDNS</SectionTitle>
  <SettingRow title="Enable" description="Answers to the name below, on every network.">
    <span class="switch"><input type="checkbox" role="switch" aria-label="Enable mDNS" checked={mdnsOn} disabled={!!app.busy || !running || !!pending.mdns}
      onchange={(e) => turn("mdns", e.currentTarget.checked)} /></span>
  </SettingRow>
  {#each shownFields.filter(([key]) => key === MDNS_KEY) as [key, f] (key)}
    {@render setting(key, f)}
  {/each}
</div>

<style>
  .net { gap: 0; padding: 22px 24px 10px; }
  .net header h2 { font-size: 24px; font-weight: 730; line-height: 1.2; letter-spacing: -0.02em; }
  .net header p { margin-top: 4px; font-size: 14px; }
  .net header { padding-bottom: 18px; }
  .net > .note { margin-bottom: 18px; }
  .net > :global(.section-title) { margin-top: 28px; padding-bottom: 10px; }
  @media (max-width: 760px) { .net { padding: 18px 16px 6px; } }
  .facts { display: flex; flex-wrap: wrap; gap: 10px 32px; padding: 12px 14px; background: var(--surface-2); border-radius: var(--r-sm); }
  .facts > div { display: grid; gap: 4px; }
  .k { font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); font-weight: 650; }
  .v { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
</style>
