<script lang="ts">
  import { onDestroy } from "svelte";
  import { app } from "#web/app.svelte.ts";
  import Icon from "./Icon.svelte";
  import Remote from "./Remote.svelte";

  let termEl: HTMLDivElement | undefined = $state();
  let remoteOpen = $state(false);
  let term = $state<{ dispose(): void } | null>(null);
  let path = $state("/data/vendor/tinkerglass/state/last_crash");
  let scan = $state((() => { try { return localStorage.getItem("tg.scan") === "1"; } catch { return false; } })());

  async function openTerminal() {
    if (!app.dev || term || !termEl) return;
    const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
    await import("@xterm/xterm/css/xterm.css");
    const t = new Terminal({ fontSize: 13, cursorBlink: true, convertEol: true });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.open(termEl);
    fit.fit();
    const sp = app.dev.adb.subprocess.shellProtocol;
    if (!sp) { t.writeln("this device has no shell protocol (v2)"); return; }
    const pty = await sp.pty({ terminalType: "xterm-256color" });
    const w = pty.input.getWriter();
    t.onData((d) => void w.write(new TextEncoder().encode(d)));
    t.onResize(({ rows, cols }) => void pty.resize(rows, cols));
    void (async () => {
      const r = pty.output.getReader();
      for (;;) {
        const { done, value } = await r.read();
        if (done) break;
        t.write(value);
      }
    })();
    term = t;
  }
  onDestroy(() => term?.dispose());

  async function pull() {
    if (!app.dev) return;
    try {
      const data = await app.dev.pull(path);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([data as BlobPart]));
      a.download = path.split("/").pop() || "file";
      a.click();
    } catch (e) { app.error = `pull ${path}: ${e instanceof Error ? e.message : e}`; }
  }
  function setScan(on: boolean) { scan = on; try { localStorage.setItem("tg.scan", on ? "1" : "0"); } catch { /* ignore */ } }
</script>

<div class="card dev">
  <div class="row between">
    <h3><Icon name="terminal" size={18} /> Developer</h3>
    <span class="small muted mono">SELinux {app.selinux ?? "?"} · tgd {app.status?.tgd} · {app.dev?.label}{app.status?.ram ? " · RAM try" : ""}</span>
  </div>
  <p class="small muted">Installs go to <code>/vendor/tinkerglass</code> (a try: a RAM overlay over it), settings and data to
    <code>/data/vendor/tinkerglass</code>. Sessions run in the stock UI's SELinux domain, enforcing, as after a boot.</p>

  <label class="check small">
    <input type="checkbox" id="dev-permissive" checked={app.permissive} onchange={(e) => app.setPermissive(e.currentTarget.checked)} />
    Leave SELinux permissive after installs and starts (nothing is refused, denials are only listed in the log). Off: the mods run exactly as after a boot, and the log lists what SELinux refused.
  </label>

  <label class="check small">
    <input type="checkbox" id="dev-scan" checked={scan} onchange={(e) => setScan(e.currentTarget.checked)} />
    When enabling ADB, also try unknown DJI command ids (only for untested firmware; their effect is unknown)
  </label>

  <details bind:open={remoteOpen}>
    <summary>Remote (screen + buttons)</summary>
    {#if remoteOpen}<Remote />{/if}
  </details>

  <details>
    <summary>Root terminal</summary>
    <div class="term" bind:this={termEl}></div>
    {#if !term}<button onclick={openTerminal}>Open terminal</button>{/if}
  </details>

  <details>
    <summary>Download a file</summary>
    <div class="row"><input type="text" id="dev-path" bind:value={path} size="44" /><button onclick={pull}>Download</button></div>
  </details>

  <details>
    <summary>Raw status</summary>
    <pre class="log">{JSON.stringify(app.status, null, 2)}</pre>
  </details>
</div>

<style>
  .dev h3 { display: inline-flex; gap: 8px; align-items: center; }
  .term { min-height: 320px; margin-top: 8px; }
  /* width 100 %: an input's own width would otherwise widen the card past a phone screen */
  #dev-path { flex: 1 1 16em; width: 100%; min-width: 0; }
</style>
