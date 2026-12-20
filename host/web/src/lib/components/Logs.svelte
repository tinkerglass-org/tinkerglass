<script lang="ts">
  import { untrack } from "svelte";
  import { app } from "#web/app.svelte.ts";
  import { devPath } from "#core/contract.ts";
  import { reportEnvironment } from "#core/report-environment.ts";
  import { collectReport } from "#core/report.ts";
  import {
    countLogLevels, extractLogComponents, filterLogLines, isNearBottom, levelCode, parseLogText,
    type LogLevelFilter, type LogSource,
  } from "#web/log-view.ts";

  let source = $state<LogSource>("tinkerglass");
  let comp = $state("all");
  let level = $state<LogLevelFilter>("all");
  let query = $state("");
  let follow = $state(false);
  let text = $state("");
  let copied = $state(false);
  let pinned = $state(true);
  let viewport = $state<HTMLDivElement | null>(null);
  let loadSeq = 0;
  let lastAppliedSeq = 0;
  let sourceGen = 0;
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;

  async function load(gen = sourceGen) {
    const seq = ++loadSeq;
    const src = source;
    if (src === "pc") {
      if (gen !== sourceGen || seq < lastAppliedSeq) return;
      lastAppliedSeq = seq;
      text = untrack(() => app.lines).join("\n");
      return;
    }
    const g = app.g;
    if (!g) {
      if (gen !== sourceGen || seq < lastAppliedSeq) return;
      lastAppliedSeq = seq;
      text = "";
      return;
    }
    const next = src === "bridge"
      ? await g.tail(devPath("run", "pcdisplay/bridge.log"), 400)
      : await app.deviceLog(600);
    if (gen !== sourceGen || seq < lastAppliedSeq) return;
    lastAppliedSeq = seq;
    text = next;
  }

  // the browser's own log needs no connection: it is what shows why there is none
  // a lost connection makes these fail: the overview says why, the log just stays as it is
  $effect(() => {
    void source;
    void app.g;
    const gen = ++sourceGen;
    lastAppliedSeq = 0;
    void load(gen).catch(() => {});
  });
  $effect(() => {
    if (source === "pc") text = app.lines.join("\n");
  });
  $effect(() => {
    if (!follow || source === "pc") return;
    void app.g;
    const gen = sourceGen;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timer = setTimeout(async () => {
        try { await load(gen); } catch {}
        if (!cancelled) schedule();
      }, 3000);
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  });
  $effect(() => () => { if (copiedTimer) clearTimeout(copiedTimer); });

  const parsed = $derived(parseLogText(text));
  const comps = $derived(extractLogComponents(parsed));
  const shown = $derived(filterLogLines(parsed, { source, comp, level, query }));
  const counts = $derived(countLogLevels(shown));
  const hasFilter = $derived((source === "tinkerglass" && comp !== "all") || level !== "all" || query.trim() !== "");

  $effect(() => {
    void shown.length;
    void shown.at(-1)?.raw;
    if (follow && pinned && viewport) viewport.scrollTop = viewport.scrollHeight;
  });

  function clearFilters() {
    comp = "all";
    level = "all";
    query = "";
  }

  function jumpToBottom() {
    pinned = true;
    if (viewport) viewport.scrollTop = viewport.scrollHeight;
  }

  function onScroll() {
    if (!viewport) return;
    pinned = isNearBottom(viewport.scrollTop, viewport.clientHeight, viewport.scrollHeight);
  }

  /** Every log, whole and unfiltered (not just what this page shows), as JSON. The bridge's
   *  logs and the state files need a root shell: ADB for this one step. */
  async function report(): Promise<string> {
    const r = await app.adb((dev) => collectReport(dev, {
      client: `web ${app.bundle?.meta.version ?? "?"} (${app.bundle?.meta.git ?? "?"}) · ${reportEnvironment(navigator.userAgent, navigator.maxTouchPoints)}`,
      firmware: app.fw?.version ?? null, status: app.status, host: app.hostLog,
    }));
    return JSON.stringify(r, null, 2);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(await report());
      copied = true;
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => { copied = false; }, 2000);
    } catch {
      app.error = "copy failed; use Download instead";
    }
  }

  async function download() {
    try {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([await report()], { type: "application/json" }));
      a.download = `tinkerglass-report-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      app.error = `report: ${e instanceof Error ? e.message : e}`;
    }
  }
</script>

<div class="card">
  <div class="row log-controls">
    <select id="log-source" bind:value={source} aria-label="Log">
      <option value="tinkerglass">tinkerglass log</option>
      <option value="bridge">PC Display bridge</option>
      <option value="pc">this computer</option>
    </select>
    {#if source === "tinkerglass"}
      <select id="log-comp" bind:value={comp} aria-label="Component">
        <option value="all">all components</option>
        {#if comp !== "all" && !comps.includes(comp)}<option value={comp}>{comp}</option>{/if}
        {#each comps as c (c)}<option>{c}</option>{/each}
      </select>
    {/if}
    <select id="log-level" bind:value={level} aria-label="Level">
      <option value="all">all levels</option>
      <option value="warn">warnings and errors</option>
      <option value="error">errors only</option>
    </select>
    <input id="log-search" type="search" bind:value={query} placeholder="Filter logs…" aria-label="Filter logs" />
    <label class="check small">
      <input type="checkbox" id="log-follow" bind:checked={follow}
        onchange={(e) => { if (e.currentTarget.checked) jumpToBottom(); }} /> follow
    </label>
    <button onclick={() => void load().catch(() => {})}>Reload</button>
  </div>

  <div class="row log-meta small muted">
    <span>
      {#if hasFilter}{shown.length} of {parsed.length} lines{:else}{parsed.length} {parsed.length === 1 ? "line" : "lines"}{/if}
    </span>
    {#if counts.error > 0}<span class="meta-err">{counts.error} {counts.error === 1 ? "error" : "errors"}</span>{/if}
    {#if counts.warn > 0}<span class="meta-warn">{counts.warn} {counts.warn === 1 ? "warning" : "warnings"}</span>{/if}
    {#if hasFilter}<button type="button" class="link" onclick={clearFilters}>Clear filters</button>{/if}
    {#if follow && !pinned}
      <button type="button" class="link meta-jump" onclick={jumpToBottom}>Auto-scroll paused · Jump to bottom</button>
    {/if}
  </div>

  <div class="log-view" role="log" aria-live="off" bind:this={viewport} onscroll={onScroll}>
    {#if parsed.length === 0}
      <p class="log-empty muted">(empty)</p>
    {:else if shown.length === 0}
      <div class="log-empty muted">
        <span>No lines match the current filter.</span>
        <button type="button" class="link" onclick={clearFilters}>Clear filters</button>
      </div>
    {:else}
      {#each shown as line, i (`${i}:${line.raw}`)}
        <div class="log-line {line.level}">
          {#if line.structured}
            <span class="stamp">{line.stamp}</span> <span class="lvl">{levelCode(line.level)}</span> <span class="comp">{line.comp}[{line.pid}]</span> <span class="msg">{line.message}</span>
          {:else}
            <span class="msg">{line.raw}</span>
          {/if}
        </div>
      {/each}
    {/if}
  </div>

  <div class="row">
    <button onclick={copy}>{copied ? "Copied" : "Copy report"}</button>
    <button onclick={download}>Download report</button>
    <span class="small muted">The report has the status, the goggles' logs and this computer's log in full (all components and levels, not just what is shown here); it contains no serial numbers.</span>
  </div>
</div>

<style>
  .log-controls { align-items: center; }
  #log-search { flex: 1 1 180px; min-width: 0; }
  .log-meta { align-items: center; gap: 12px; }
  .meta-err { color: var(--bad); font-weight: 600; }
  .meta-warn { color: var(--warn); font-weight: 600; }
  .meta-jump { margin-left: auto; }
  .log-view {
    background: var(--surface-2);
    border: 1px solid var(--line);
    border-radius: var(--r-sm);
    padding: 8px 0;
    overflow: auto;
    max-height: 420px;
    font-family: var(--f-mono);
    font-size: 12.5px;
    line-height: 1.5;
  }
  .log-line {
    padding: 2px 14px;
    border-left: 3px solid transparent;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .log-line.warn { background: var(--warn-soft); border-left-color: var(--warn); }
  .log-line.error { background: var(--bad-soft); border-left-color: var(--bad); }
  .log-line.debug { color: var(--muted); }
  .stamp { color: var(--muted); }
  .lvl { font-weight: 650; }
  .log-line.info .lvl { color: var(--muted); }
  .log-line.warn .lvl { color: var(--warn); }
  .log-line.error .lvl { color: var(--bad); }
  .comp { color: var(--accent); font-weight: 560; }
  .log-empty {
    margin: 0;
    padding: 12px 14px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    font-family: var(--f-ui);
    font-size: 13.5px;
  }
</style>
