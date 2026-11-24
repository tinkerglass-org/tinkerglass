<script lang="ts">
  import { app } from "#web/app.svelte.ts";
  import Connect from "#web/components/Connect.svelte";
  import FirmwareDialog from "#web/components/FirmwareDialog.svelte";
  import Icon from "#web/components/Icon.svelte";
  import Install from "#web/components/Install.svelte";
  import Overview from "#web/components/Overview.svelte";
  import Working from "#web/components/Working.svelte";

  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const webusb = typeof navigator !== "undefined" && "usb" in navigator && window.isSecureContext;
  // every iOS browser is Safari underneath (iPadOS also says "Macintosh", but has touch)
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);

  // dev server only (stripped from builds): ?demo=<screen> shows a screen with made-up state
  if (import.meta.env.DEV && typeof location !== "undefined" && location.search.includes("demo="))
    void import("#web/demo.ts").then((m) => m.demo(new URLSearchParams(location.search).get("demo") ?? ""));
</script>

<svelte:head><title>tinkerglass — app</title></svelte:head>

<section class="wrap stack page">
  {#if app.error && app.screen !== "working"}
    <div class="note bad" role="alert">
      <Icon name="alert" />
      <strong>Something went wrong</strong>
      <span>{app.error}</span>
      <div><button class="link" onclick={() => (app.error = null)}>Dismiss</button></div>
    </div>
  {/if}

  {#if !webusb && !app.dev}
    <div class="card start">
      <span class="ico bad"><Icon name="unlink" size={24} /></span>
      {#if ios}
        <h2>iPhone and iPad can't connect to the goggles</h2>
        <p class="muted">Apple lets no browser on iOS or iPadOS talk to USB devices (WebUSB), not even Chrome or Edge there.
          Use Chrome or Edge on a computer, or Chrome on an Android phone.</p>
      {:else if typeof window !== "undefined" && !window.isSecureContext}
        <h2>Open this page over https</h2>
        <p class="muted">Browsers allow USB access only on secure pages (https, or localhost).</p>
      {:else}
        <h2>This browser can't talk to USB devices</h2>
        <p class="muted">Connecting needs WebUSB, which only Chromium-based browsers have: Chrome, Edge, Opera or Brave on a
          computer, or Chrome on Android. Firefox and Safari can't connect.</p>
      {/if}
    </div>
  {:else if app.screen === "start" || app.screen === "connecting"}
    <Connect />
  {:else if app.screen === "working"}
    <Working />
  {:else if app.screen === "install"}
    <Install />
  {:else}
    <Overview />
  {/if}
</section>

{#if app.fwQuestion}<FirmwareDialog />{/if}

<style>
  .page { padding-block: 28px 40px; }
  .start { max-width: 640px; }
  .ico { display: inline-grid; place-items: center; width: 48px; height: 48px; border-radius: 14px; }
  .ico.bad { background: var(--bad-soft); color: var(--bad); }
</style>
