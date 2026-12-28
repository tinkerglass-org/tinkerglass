<script lang="ts">
  // PC Display & Phone Cinema panel:
  //   1. Cinema Mode (Android phones & PC): play ANY local movie (.mp4/.mkv/.webm) straight to
  //      the Goggles 3 OLEDs (2D 1080p or hardware 3D SBS 2560x720) over USB-C via WebCodecs,
  //      while stereo audio plays natively to your phone's Bluetooth earbuds/headphones!
  //   2. Desktop Screen Share (PC): stream a desktop screen or window + 100 Hz IMU head tracking.
  import { onDestroy } from "svelte";
  import type { PanelCapture, PanelClient } from "#tg/panel";
  import {
    createVideoFileCapture, fmtClock, MONO_H, MONO_W, SBS_H, SBS_W,
    type CinemaCaptureHandle, type CinemaMode,
  } from "./cinema.ts";
  import { describe, refusal, type AccelPref, type CodecPref, type Selection } from "./encoder.ts";
  import { PoseView } from "./posegfx.ts";
  import { H, W, measureRefresh, probeEncoders, startStream, type ActualEncoder, type StreamHandle, type StreamStats } from "./stream.ts";

  let { client }: { client: PanelClient } = $props();

  const canCaptureScreen = typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia;
  const webcodecs = typeof window !== "undefined" && "VideoEncoder" in window;
  const linux = typeof navigator !== "undefined" && /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);

  // Default to Cinema Mode on phones (where getDisplayMedia is unavailable), Screen Share on desktop
  let tab = $state<"screen" | "cinema">(canCaptureScreen ? "screen" : "cinema");

  // Shared stream state
  let handle: StreamHandle | null = $state(null);
  let activeMode = $state<"screen" | "cinema" | null>(null);
  let starting = $state(false);
  let fps = $state(canCaptureScreen ? 60 : 30);
  let mbps = $state(canCaptureScreen ? 20 : 12);
  let codec = $state<CodecPref>("auto");
  let accel = $state<AccelPref>("auto");
  let head = $state(false);
  let stats = $state<StreamStats | null>(null);
  let running = $state<ActualEncoder | null>(null);
  let note = $state("");
  let canvas: HTMLCanvasElement | undefined = $state();
  let pose: PoseView | null = null;
  const lifetime = new AbortController();

  // Cinema Mode (local movie file) state
  let videoEl: HTMLVideoElement | undefined = $state();
  let movieName = $state("");
  let movieUrl = $state("");
  let movieReady = $state(false);
  let movieDuration = $state(0);
  let movieTime = $state(0);
  let moviePaused = $state(true);
  let movieMuted = $state(false);
  let movieVol = $state(1);
  let cinemaMode = $state<CinemaMode>("2d");
  let cinemaZoom = $state(90);
  let btDelayMs = $state(0);
  let cinemaCap: CinemaCaptureHandle | null = null;

  $effect(() => { if (canvas && !pose) pose = new PoseView(canvas); });

  const targetW = $derived(tab === "cinema" && cinemaMode !== "2d" ? SBS_W : MONO_W);
  const targetH = $derived(tab === "cinema" && cinemaMode !== "2d" ? SBS_H : MONO_H);
  const want = $derived({ codec, accel, fps, bitrate: mbps * 1e6, width: targetW, height: targetH });

  let probe = $state<Selection | undefined>(undefined);
  $effect(() => {
    const w = want;
    probe = undefined;
    if (!webcodecs) return;
    let current = true;
    probeEncoders(w.fps, w.bitrate, w.codec, w.accel, w.width, w.height).then((s) => { if (current) probe = s; });
    return () => { current = false; };
  });
  const planned = $derived(probe?.candidates[0]);
  const hwRefused = $derived(!!probe?.refused.some(([, a]) => a === "hardware"));

  let refresh = $state<number | null>(null);
  $effect(() => { measureRefresh().then((r) => (refresh = r)); });

  // Live update cinema zoom / Bluetooth A/V sync delay while streaming
  $effect(() => {
    cinemaCap?.update({ mode: cinemaMode, zoomPct: cinemaZoom, btDelayMs });
  });

  function switchTab(next: "screen" | "cinema") {
    if (handle) return;
    tab = next;
    note = "";
    if (next === "cinema" && fps > 60) fps = 30;
  }

  function onMoviePicked(ev: Event) {
    const input = ev.currentTarget as HTMLInputElement;
    const f = input.files?.[0];
    if (!f) return;
    if (movieUrl) URL.revokeObjectURL(movieUrl);
    movieUrl = URL.createObjectURL(f);
    movieName = f.name;
    movieReady = false;
    movieTime = 0;
    movieDuration = 0;
    note = "";
    if (videoEl) {
      videoEl.src = movieUrl;
      videoEl.load();
    }
  }

  function onVideoMeta() {
    if (!videoEl) return;
    movieReady = true;
    movieDuration = videoEl.duration || 0;
    moviePaused = videoEl.paused;
  }

  function togglePlay() {
    if (!videoEl) return;
    if (videoEl.paused) void videoEl.play();
    else videoEl.pause();
  }

  function seekBy(deltaSec: number) {
    if (!videoEl || !movieDuration) return;
    videoEl.currentTime = Math.min(movieDuration, Math.max(0, videoEl.currentTime + deltaSec));
    movieTime = videoEl.currentTime;
    cinemaCap?.pushNow();
  }

  function onSeekInput(ev: Event) {
    if (!videoEl) return;
    const val = Number((ev.currentTarget as HTMLInputElement).value);
    videoEl.currentTime = val;
    movieTime = val;
    cinemaCap?.pushNow();
  }

  function onVolumeInput(ev: Event) {
    movieVol = Number((ev.currentTarget as HTMLInputElement).value);
    if (videoEl) { videoEl.volume = movieVol; videoEl.muted = movieVol === 0; movieMuted = videoEl.muted; }
  }

  function toggleMute() {
    movieMuted = !movieMuted;
    if (videoEl) videoEl.muted = movieMuted;
  }

  async function startScreen() {
    note = ""; starting = true;
    let shared: PanelCapture | null = null;
    try {
      shared = await client.capture.start({ fps, width: W, height: H });
      lifetime.signal.throwIfAborted();
      activeMode = "screen";
      handle = await startStream({
        client, capture: shared, signal: lifetime.signal, fps, bitrate: mbps * 1e6, codec, accel,
        layout: "mono", headTracking: head,
        onEncoder: (e) => (running = e),
        onStatus: (s) => (stats = s),
        onPose: (p) => pose?.set(p.yaw, p.pitch, p.roll),
        onLog: (l) => console.info(`pcdisplay: ${l}`),
        onStop: (r) => { note = `stopped: ${r}`; handle = null; activeMode = null; stats = null; running = null; pose?.reset(); },
      });
    } catch (e) {
      void shared?.stop().catch(() => {});
      note = e instanceof Error ? e.message : String(e);
      handle = null; activeMode = null; running = null;
    } finally {
      starting = false;
    }
  }

  async function startCinema() {
    if (!videoEl || !movieReady) { note = "Select a movie file first."; return; }
    note = ""; starting = true;
    try {
      // Must play inside user gesture so Android Chrome allows unmuted Bluetooth audio!
      videoEl.muted = movieMuted;
      videoEl.volume = movieVol;
      await videoEl.play();
      cinemaCap = createVideoFileCapture(videoEl, fps, { mode: cinemaMode, zoomPct: cinemaZoom, btDelayMs });
      activeMode = "cinema";
      handle = await startStream({
        client,
        capture: cinemaCap.capture,
        signal: lifetime.signal,
        fps,
        bitrate: mbps * 1e6,
        codec,
        accel,
        layout: cinemaMode === "2d" ? "mono" : "sbs",
        headTracking: false,
        onEncoder: (e) => (running = e),
        onStatus: (s) => (stats = s),
        onLog: (l) => console.info(`pcdisplay-cinema: ${l}`),
        onStop: (r) => {
          note = `stopped: ${r}`;
          handle = null; activeMode = null; stats = null; running = null; cinemaCap = null;
          if (videoEl && !videoEl.paused) videoEl.pause();
        },
      });
    } catch (e) {
      void cinemaCap?.capture.stop().catch(() => {});
      cinemaCap = null;
      note = e instanceof Error ? e.message : String(e);
      handle = null; activeMode = null; running = null;
    } finally {
      starting = false;
    }
  }

  const stop = () => handle?.stop("stopped");

  onDestroy(() => {
    lifetime.abort();
    void handle?.stop("page left");
    if (movieUrl) URL.revokeObjectURL(movieUrl);
  });

  const slowCapture = $derived(activeMode === "screen" && !!stats && stats.captureFps > 0 && stats.captureFps < fps * 0.9);
</script>

<div class="stack tight">
  <div class="tabs" role="tablist" aria-label="PC Display mode">
    <button type="button" role="tab" aria-selected={tab === "cinema"} class:active={tab === "cinema"}
            disabled={!!handle} onclick={() => switchTab("cinema")}>
      Cinema · Local Video (Phone &amp; PC)
    </button>
    <button type="button" role="tab" aria-selected={tab === "screen"} class:active={tab === "screen"}
            disabled={!!handle} onclick={() => switchTab("screen")}>
      Desktop Screen Share (PC)
    </button>
  </div>

  {#if !webcodecs && !handle}
    <div class="note warn small">
      <strong>This browser has no WebCodecs video encoder.</strong>
      <span>Use Chrome, Edge, or Brave (Android or desktop), or eyepiece-pc on a computer.</span>
    </div>
  {:else if tab === "cinema"}
    <div class="note info small">
      <strong>Watch movies from your Android phone with Bluetooth audio!</strong>
      <span>Plug your phone into Goggles 3 over USB-C and pair your Bluetooth earbuds to your <b>phone</b>.
      Your phone plays the stereo audio to your earbuds while streaming 1080p 2D or hardware 3D SBS video to the OLED panels.</span>
    </div>

    <div class="row small">
      <label class="file-btn">
        <input type="file" accept="video/*,.mp4,.mkv,.webm,.mov" onchange={onMoviePicked} disabled={!!handle || starting} />
        <span>{movieName ? "Change movie…" : "Choose movie file (.mp4 / .mkv / .webm)"}</span>
      </label>
      {#if movieName}<span class="mono">{movieName}</span>{/if}
    </div>

    <!-- svelte-ignore a11y_media_has_caption -->
    <video
      bind:this={videoEl}
      class="preview"
      class:hidden={!movieUrl}
      playsinline
      onloadedmetadata={onVideoMeta}
      ontimeupdate={() => { if (videoEl) movieTime = videoEl.currentTime; }}
      onplay={() => (moviePaused = false)}
      onpause={() => (moviePaused = true)}
      onseeked={() => cinemaCap?.pushNow()}
    ></video>

    {#if !handle}
      <div class="row small">
        <label>Mode
          <select bind:value={cinemaMode} disabled={starting}>
            <option value="2d">2D Cinema (1920×1080)</option>
            <option value="hsbs">3D Half-SBS (2560×720 Dual OLED)</option>
            <option value="fsbs">3D Full-SBS (2560×720 Dual OLED)</option>
          </select>
        </label>
        <label>Screen size
          <select bind:value={cinemaZoom} disabled={starting}>
            <option value={100}>100% Full OLED</option>
            <option value={90}>90% Theater (comfortable)</option>
            <option value={78}>78% Back row</option>
          </select>
        </label>
        <label>fps
          <select bind:value={fps} disabled={starting}>
            <option value={24}>24</option>
            <option value={30}>30</option>
            <option value={60}>60</option>
          </select>
        </label>
        <label>Mbit/s
          <select bind:value={mbps} disabled={starting}>
            <option value={8}>8</option>
            <option value={12}>12</option>
            <option value={20}>20</option>
          </select>
        </label>
        <label>codec
          <select bind:value={codec} disabled={starting}>
            <option value="auto">Auto (H.265 / H.264)</option>
            <option value="h264">H.264</option>
            <option value="hevc">H.265</option>
          </select>
        </label>
        <label>encoder
          <select bind:value={accel} disabled={starting}>
            <option value="auto">Auto (hardware first)</option>
            <option value="hardware">Hardware</option>
            <option value="software">Software</option>
          </select>
        </label>
      </div>

      <div class="row small">
        <label class="slider-lbl">
          Bluetooth A/V lip-sync delay: <span class="mono">{btDelayMs} ms</span>
          <input type="range" min="0" max="280" step="10" bind:value={btDelayMs} />
        </label>
        <span class="muted">(Try 120–160 ms if Bluetooth earbuds sound slightly behind video)</span>
      </div>

      {#if probe === undefined}
        <p class="small muted">Checking browser WebCodecs encoders…</p>
      {:else if planned}
        <p class="small"><span class="muted">Encoder ready:</span> <span class="mono">{describe(planned, want)}</span></p>
      {:else}
        <div class="note warn small">
          <strong>Not confirmed by this browser.</strong>
          <span>{refusal(want, probe.refused)}.</span>
        </div>
      {/if}

      <div>
        <button class="primary" onclick={startCinema} disabled={!movieReady || !planned || starting}>
          {starting ? "Starting goggles cinema…" : "Play on Goggles 3"}
        </button>
      </div>
    {:else}
      <div class="cinema-bar">
        <div class="row">
          <button onclick={togglePlay}>{moviePaused ? "Play" : "Pause"}</button>
          <button onclick={() => seekBy(-10)}>−10 s</button>
          <button onclick={() => seekBy(10)}>+10 s</button>
          <button onclick={toggleMute}>{movieMuted ? "Unmute" : "Mute"}</button>
          <button class="danger" onclick={stop}>Stop Cinema</button>
        </div>
        <div class="row small seek-row">
          <span class="mono">{fmtClock(movieTime)}</span>
          <input class="seek" type="range" min="0" max={movieDuration || 1} step="0.5" value={movieTime} oninput={onSeekInput} />
          <span class="mono">{fmtClock(movieDuration)}</span>
        </div>
        <div class="row small">
          <label>Screen size
            <select bind:value={cinemaZoom}>
              <option value={100}>100%</option>
              <option value={90}>90%</option>
              <option value={78}>78%</option>
            </select>
          </label>
          <label>BT sync <span class="mono">{btDelayMs} ms</span>
            <input type="range" min="0" max="280" step="10" bind:value={btDelayMs} />
          </label>
          <label>Vol
            <input type="range" min="0" max="1" step="0.05" value={movieVol} oninput={onVolumeInput} />
          </label>
        </div>
      </div>
    {/if}
  {:else}
    <p class="small muted">Streams a screen or window of this computer to the goggles over USB-C. For daily PC use (lower latency, any GPU, opentrack output) use eyepiece-pc (<code>http://127.0.0.1:4174/</code>).</p>
    {#if !canCaptureScreen && !handle}
      <div class="note warn small">
        <strong>Desktop screen sharing needs a computer.</strong>
        <span>Mobile browsers cannot share their whole screen — switch to the <b>Cinema · Local Video</b> tab above to play movies directly from your phone!</span>
      </div>
    {:else if !handle}
      <div class="row small">
        <label>fps <select id="pc-fps" bind:value={fps} disabled={starting}><option value={60}>60</option><option value={100}>100</option></select></label>
        <label>Mbit/s <select id="pc-mbps" bind:value={mbps} disabled={starting}><option value={10}>10</option><option value={20}>20</option><option value={40}>40</option></select></label>
        <label>codec <select id="pc-codec" bind:value={codec} disabled={starting}><option value="auto">Auto (H.265, else H.264)</option><option value="h264">H.264</option><option value="hevc">H.265</option></select></label>
        <label>encoder <select id="pc-accel" bind:value={accel} disabled={starting}><option value="auto">Auto (hardware, else software)</option><option value="hardware">Hardware</option><option value="software">Software</option></select></label>
        <label class="check"><input type="checkbox" id="pc-head" bind:checked={head} disabled={starting} /> head tracking</label>
      </div>
      {#if probe === undefined}
        <p class="small muted">Asking the browser which encoders it can use…</p>
      {:else if planned}
        <p class="small"><span class="muted">Will use:</span> <span class="mono">{describe(planned, want)}</span></p>
        {#if planned.accel === "software"}
          <p class="small muted">A software encoder may not keep up at {W}x{H} and {fps} fps (CPU load, latency); the numbers while streaming show what it manages.</p>
        {/if}
      {:else}
        <div class="note warn small">
          <strong>Not confirmed by this browser.</strong>
          <span>{refusal(want, probe.refused)}.</span>
          {#if hwRefused}
            <span>It may still have a hardware encoder it doesn't report for this setting{#if linux}; on Linux Chrome's is off by default (start Chrome with <code>--enable-features=AcceleratedVideoEncoder,VaapiVideoEncoder</code>){:else}; check chrome://gpu{/if}.</span>
          {/if}
        </div>
      {/if}
      <div><button class="primary" onclick={startScreen} disabled={!planned || starting}>{starting ? "Starting…" : "Stream to the goggles"}</button></div>
    {:else}
      <div class="row">
        <button onclick={stop}>Stop</button>
        <label class="check small"><input type="checkbox" id="pc-head-live" bind:checked={head} onchange={() => handle?.setHeadTracking(head)} /> head tracking</label>
        {#if head}<button class="link" onclick={() => handle?.recenter()}>Recenter</button>{/if}
      </div>
    {/if}
  {/if}

  {#if handle && running}
    <p class="small"><span class="muted">Encoder:</span> <span class="mono">{running.summary}</span> ·
      <span class="mono">{running.codecString}, {running.width}×{running.height}</span></p>
  {/if}
  {#if handle && stats}
    <p class="small mono">capture {stats.captureFps.toFixed(0)} fps{#if stats.source} of {stats.source}{/if}
      · encoded {stats.fps.toFixed(0)} fps · {stats.mbps.toFixed(1)} Mbit/s{#if stats.encDropped} · {stats.encDropped} skipped{/if}
      · send→shown {stats.sendToShownP50.toFixed(0)}/{stats.sendToShownP95.toFixed(0)} ms · encode {stats.encodeP50.toFixed(1)} ms</p>
    {#if slowCapture}
      <p class="small muted">The capture delivers {stats.captureFps.toFixed(0)} of {fps} fps{#if refresh} (this display: ~{refresh} Hz){/if}.</p>
    {/if}
  {/if}
  <canvas bind:this={canvas} width="160" height="120" class:hidden={!head || !handle || activeMode !== "screen"} aria-label="Head pose"></canvas>
  {#if note}<div class="small muted">{note}</div>{/if}
</div>

<style>
  .tight { gap: 10px; }
  label { display: inline-flex; gap: 6px; align-items: center; }
  .hidden { display: none; }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
  .tabs button { padding: 6px 12px; border-radius: 8px; border: 1px solid var(--line, #2a343b); background: transparent; color: inherit; cursor: pointer; font-size: 13px; }
  .tabs button.active { background: var(--accent-soft, rgba(95, 212, 196, 0.16)); border-color: var(--accent, #5fd4c4); font-weight: 600; }
  .file-btn { position: relative; overflow: hidden; padding: 6px 12px; border-radius: 8px; border: 1px dashed var(--accent, #5fd4c4); cursor: pointer; }
  .file-btn input[type="file"] { position: absolute; inset: 0; opacity: 0; cursor: pointer; }
  .preview { width: min(360px, 100%); max-height: 204px; background: #000; border-radius: 8px; border: 1px solid var(--line, #2a343b); }
  .cinema-bar { display: grid; gap: 8px; padding: 10px; border-radius: 10px; border: 1px solid var(--line, #2a343b); }
  .seek-row { width: 100%; align-items: center; }
  .seek { flex: 1; min-width: 140px; }
  .slider-lbl { flex-wrap: wrap; }
  .note.info { border-left: 3px solid var(--accent, #5fd4c4); padding: 8px 10px; background: rgba(95, 212, 196, 0.08); border-radius: 6px; display: grid; gap: 4px; }
</style>
