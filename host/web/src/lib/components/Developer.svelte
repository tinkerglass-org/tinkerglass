<script lang="ts">
  import { onDestroy } from "svelte";
  import { resolve } from "$app/paths";
  import { app } from "#web/app.svelte.ts";
  import { INTERACTIVE_SHELL } from "#core/contract.ts";
  import type { ShellSession } from "#core/link.ts";
  import Icon from "./Icon.svelte";
  import Remote from "./Remote.svelte";
  import SectionTitle from "./SectionTitle.svelte";

  let termEl: HTMLDivElement | undefined = $state();
  let term = $state<{ dispose(): void } | null>(null);
  let shell: ShellSession | null = null;
  /** the shell in `term` ended; its last output stays until a new one opens */
  let ended = $state(false);
  /** the root terminal's warning was read and accepted (this page view only) */
  let rootOk = $state(false);
  let path = $state("/data/tinkerglass/state/last_crash");
  let scan = $state((() => { try { return localStorage.getItem("tg.scan") === "1"; } catch { return false; } })());

  /** the terminal's code is being loaded: a second click must not open a second one */
  let opening = $state(false);
  async function openTerminal() {
    if (opening) return;
    opening = true;
    try { await startTerminal(); }
    catch (e) { app.error = `terminal: ${e instanceof Error ? e.message : e}`; }
    finally { opening = false; }
  }
  async function startTerminal() {
    if (!app.g || (term && !ended) || !termEl) return;
    await shell?.close().catch(() => {});
    shell = null;
    term?.dispose();
    term = null;
    ended = false;
    const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
    await import("@xterm/xterm/css/xterm.css");
    const t = new Terminal({ fontSize: 13, cursorBlink: true, convertEol: true });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.open(termEl);
    fit.fit();
    term = t;
    try {
      // not a plain login shell: DJI's rc asks production units for a debug password (contract.ts)
      const pty = await app.g.link.openShell({
        command: INTERACTIVE_SHELL, rows: t.rows, cols: t.cols, term: "xterm-256color",
        onData: (d) => t.write(d),
      });
      shell = pty;
      let inputLost = false;
      t.onData((d) => void pty.write(d).catch((e) => {
        if (inputLost) return;
        inputLost = true;
        t.writeln(`\r\n[input lost: ${e instanceof Error ? e.message : e}]`);
      }));
      t.onResize(({ rows, cols }) => void pty.resize(rows, cols).catch(() => {}));
      void pty.exited.then((code) => `exit ${code}`, (e) => (e instanceof Error ? e.message : String(e))).then((why) => {
        t.writeln(`\r\n[shell ended: ${why}]`);
        if (shell === pty) shell = null;
        if (term === t) ended = true;
      });
    } catch (e) {
      t.writeln(`\r\n[could not open shell: ${e instanceof Error ? e.message : e}]`);
      if (term === t) ended = true;
    }
  }
  onDestroy(() => { void shell?.close().catch(() => {}); shell = null; term?.dispose(); });

  async function pull() {
    if (!app.g) return;
    try {
      const data = await app.g.device().pull(path);
      const url = URL.createObjectURL(new Blob([data as BlobPart]));
      const a = document.createElement("a");
      a.href = url;
      a.download = path.split("/").pop() || "file";
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) { app.error = `pull ${path}: ${e instanceof Error ? e.message : e}`; }
  }
  function setScan(on: boolean) { scan = on; try { localStorage.setItem("tg.scan", on ? "1" : "0"); } catch { /* ignore */ } }
  import { TRUST_POLICY } from "#core/mod/trust.ts";
  import { highlightJson } from "#web/json-highlight.ts";
</script>

<SectionTitle>Connection</SectionTitle>
<div class="part">
  <p class="small mono">tgd {app.status?.tgd} · {app.g?.via === "usb" ? "USB link" : app.dev?.label ?? "ADB"}</p>
  <p class="small muted">Installs go to <code>/vendor/tinkerglass</code>, settings and data to
    <code>/data/tinkerglass</code>. Sessions run in the stock UI's SELinux domain, permissive (connecting switches goggles that booted stock).
    <a href={resolve("/app/diagnostics")}>Diagnostics</a></p>
</div>

<SectionTitle>Options</SectionTitle>
<div class="part">
  <label class="check small">
    <input type="checkbox" id="dev-scan" checked={scan} onchange={(e) => setScan(e.currentTarget.checked)} />
    When enabling ADB, also try unknown DJI command ids (only for untested firmware; their effect is unknown)
  </label>
  <label class="check small">
    <input type="checkbox" bind:checked={app.allowUntrusted} />
    Show and install untrusted mods: not built in the {TRUST_POLICY.org} organization or trusted by maintainers, including ZIPs (not recommended; this page session only)
  </label>
</div>

<SectionTitle>Remote (screen + buttons)</SectionTitle>
<div class="part">
  <Remote />
</div>

<SectionTitle>Root terminal</SectionTitle>
<div class="part">
  {#if !rootOk}
    <div class="note bad root-warn" role="alert">
      <Icon name="alert" />
      <strong>A root shell can brick the goggles for good.</strong>
      <span>Every command runs as root, with nothing in between to check it or undo it. A wrong
        command can damage the goggles permanently, with no known way to repair them, not even by DJI's
        own update. In particular:</span>
      <ul>
        <li><strong>Never write to <code>/system</code></strong> (no remount, no new files): its integrity check
          reboots the goggles on any change, again and again.</li>
        <li>Don't <code>dd</code> to partitions in <code>/dev/block</code>, don't remount <code>/vendor</code>
          (only tinkerglass' installer changes it), don't format or delete things in <code>/data</code> or <code>/cache</code>.</li>
        <li>Don't run DJI's test scripts (<code>test_fan*.sh</code>, <code>*production_check*</code>,
          <code>*temperature*.sh</code>): they drive the fan and sensors outside their limits.</li>
        <li>Be careful with <code>setprop</code>, <code>kill</code> and anything in <code>/sys</code> or <code>/proc</code>:
          they change the running system.</li>
      </ul>
      <span>Use it only if you know exactly what each command does. Reading (<code>ls</code>, <code>cat</code>,
        <code>ps</code>) is safe.</span>
      <div><button class="danger" onclick={() => (rootOk = true)}>I understand the risk</button></div>
    </div>
  {:else}
    <p class="small muted">Runs as root through the control link. <code>exit</code> ends it.</p>
    <div class="term" bind:this={termEl}></div>
    {#if !term || ended}<div><button class="danger" disabled={opening} onclick={openTerminal}><Icon name="terminal" size={18} /> {opening ? "Opening…" : ended ? "Open a new root terminal" : "Open root terminal"}</button></div>{/if}
  {/if}
</div>

<SectionTitle>Download a file</SectionTitle>
<div class="part">
  <div class="row"><input type="text" id="dev-path" bind:value={path} size="44" /><button onclick={pull}>Download</button></div>
</div>

<SectionTitle>Raw status</SectionTitle>
<div class="part">
  <pre class="log"><code>{#each highlightJson(app.status ?? null) as token, i (i)}<span class={token.kind}>{token.text}</span>{/each}</code></pre>
</div>

<style>
  .part { display: grid; gap: 10px; min-width: 0; padding: 20px 0; border-top: 1px solid var(--line); }
  .term { min-height: 320px; }
  .term:empty { min-height: 0; }
  .root-warn ul { margin: 4px 0; padding-left: 20px; display: grid; gap: 4px; }
  /* width 100 %: an input's own width would otherwise widen the card past a phone screen */
  .key { color: var(--accent); }
  .string { color: var(--accent-2); }
  .number { color: var(--warn); }
  .literal { color: var(--bad); }
  #dev-path { flex: 1 1 16em; width: 100%; min-width: 0; }
</style>
