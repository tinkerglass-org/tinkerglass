// cinema.ts — Local video file capture for PC Display Cinema Mode (Android phones & PC).
//
// Why this works on Android phones where screen sharing fails:
//   Chrome on Android does not expose navigator.mediaDevices.getDisplayMedia(), so regular
//   desktop screen sharing is unavailable on phones. However, Chrome on Android DOES support
//   WebUSB, <input type="file">, <video>, OffscreenCanvas, and WebCodecs VideoEncoder.
//
//   The phone plays the movie locally (sending stereo audio straight to the user's Bluetooth
//   earbuds/headphones!) while this module grabs every video frame, scales/crops it to 2D
//   1920x1080 or hardware 3D SBS 2560x720 with optional cinema zoom and Bluetooth A/V sync
//   delay, and feeds VideoFrames straight into pcdisplay's WebCodecs + WebUSB pipeline.
import type { PanelCapture } from "#tg/panel";

export type CinemaMode = "2d" | "hsbs" | "fsbs";
export type StreamLayout = "mono" | "sbs";

export const MONO_W = 1920, MONO_H = 1080;
export const SBS_W = 2560, SBS_H = 720;

export interface CinemaRect {
  sx: number; sy: number; sw: number; sh: number;
  dx: number; dy: number; dw: number; dh: number;
}

export interface CinemaLayoutSpec {
  layout: StreamLayout;
  outW: number;
  outH: number;
  /** One draw rect for 2D mono, or [leftEye, rightEye] for 3D SBS. */
  draws: CinemaRect[];
}

/** Pure geometry calculator for 2D Cinema (with theater zoom) and 3D Half/Full SBS. */
export function computeCinemaLayout(
  srcW: number,
  srcH: number,
  mode: CinemaMode,
  zoomPct: number,
): CinemaLayoutSpec {
  const z = Math.min(100, Math.max(60, zoomPct)) / 100;
  const sw = Math.max(2, Math.round(srcW));
  const sh = Math.max(2, Math.round(srcH));

  if (mode === "2d") {
    const boxW = Math.round(MONO_W * z);
    const boxH = Math.round(MONO_H * z);
    const scale = Math.min(boxW / sw, boxH / sh);
    const dw = Math.max(2, Math.round(sw * scale) & ~1);
    const dh = Math.max(2, Math.round(sh * scale) & ~1);
    return {
      layout: "mono",
      outW: MONO_W,
      outH: MONO_H,
      draws: [{
        sx: 0, sy: 0, sw, sh,
        dx: (MONO_W - dw) >> 1, dy: (MONO_H - dh) >> 1, dw, dh,
      }],
    };
  }

  // Hardware 3D SBS on Goggles 3: VOP0 = left half [0..1280), VOP1 = right half [1280..2560)
  const eyeW = SBS_W / 2;
  const eyeH = SBS_H;
  const srcEyeW = Math.max(2, Math.floor(sw / 2));
  // Half-SBS stores each 16:9 eye horizontally squeezed to half width (effective aspect = 2 * srcEyeW / sh);
  // Full-SBS stores each eye at full aspect ratio (srcEyeW / sh).
  const effAspect = mode === "hsbs" ? (srcEyeW * 2) / sh : srcEyeW / sh;
  const boxW = Math.round(eyeW * z);
  const boxH = Math.round(eyeH * z);
  let dw = boxW;
  let dh = Math.round(dw / effAspect);
  if (dh > boxH) {
    dh = boxH;
    dw = Math.round(dh * effAspect);
  }
  dw = Math.max(2, dw & ~1);
  dh = Math.max(2, dh & ~1);
  const offX = (eyeW - dw) >> 1;
  const offY = (eyeH - dh) >> 1;
  return {
    layout: "sbs",
    outW: SBS_W,
    outH: SBS_H,
    draws: [
      { sx: 0,       sy: 0, sw: srcEyeW, sh, dx: offX,        dy: offY, dw, dh },
      { sx: srcEyeW, sy: 0, sw: srcEyeW, sh, dx: eyeW + offX, dy: offY, dw, dh },
    ],
  };
}

export interface CinemaLiveConfig {
  mode: CinemaMode;
  zoomPct: number;       // 78, 88, 100
  btDelayMs: number;     // 0..300 ms video delay to lip-sync with Bluetooth A2DP earbuds
}

/** Format seconds as H:MM:SS or MM:SS. */
export function fmtClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`
    : `${m}:${String(r).padStart(2, "0")}`;
}

export interface CinemaCaptureHandle {
  capture: PanelCapture;
  update(cfg: Partial<CinemaLiveConfig>): void;
  pushNow(): void;
}

/**
 * Turns a local <video> element into a PanelCapture stream for pcdisplay's startStream().
 * The browser plays the audio track locally (straight to Bluetooth headphones on Android/PC)
 * while frames are drawn into an OffscreenCanvas and emitted as VideoFrames.
 */
export function createVideoFileCapture(
  video: HTMLVideoElement,
  fps: number,
  initial: CinemaLiveConfig,
): CinemaCaptureHandle {
  const cfg: CinemaLiveConfig = { ...initial };
  const targetLayout: StreamLayout = cfg.mode === "2d" ? "mono" : "sbs";
  const outW = targetLayout === "sbs" ? SBS_W : MONO_W;
  const outH = targetLayout === "sbs" ? SBS_H : MONO_H;

  const canvas = new OffscreenCanvas(outW, outH);
  const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true })!;
  const delayQ: { emitAt: number; frame: VideoFrame }[] = [];

  let stopped = false;
  let ctrl: ReadableStreamDefaultController<VideoFrame> | null = null;
  let rafId = 0;
  let rvfcId = 0;
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  let lastEmitMs = 0;
  const minIntervalMs = Math.max(8, Math.floor(1000 / Math.max(1, fps)) - 1);

  const flushDelayed = (now: number) => {
    while (delayQ.length && delayQ[0].emitAt <= now) {
      const item = delayQ.shift()!;
      if (stopped || !ctrl) { item.frame.close(); continue; }
      try { ctrl.enqueue(item.frame); } catch { item.frame.close(); }
    }
  };

  const renderFrame = (force = false) => {
    if (stopped || !ctrl) return;
    const now = performance.now();
    flushDelayed(now);
    if (!force && now - lastEmitMs < minIntervalMs) return;
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    lastEmitMs = now;

    // Keep output dimensions fixed to the negotiated stream layout (mono vs sbs)
    const effectiveMode: CinemaMode = targetLayout === "mono" ? "2d" : (cfg.mode === "2d" ? "hsbs" : cfg.mode);
    const spec = computeCinemaLayout(video.videoWidth, video.videoHeight, effectiveMode, cfg.zoomPct);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, outW, outH);
    for (const d of spec.draws) {
      ctx.drawImage(video, d.sx, d.sy, d.sw, d.sh, d.dx, d.dy, d.dw, d.dh);
    }

    const tsUs = Math.round(now * 1000);
    const vf = new VideoFrame(canvas, { timestamp: tsUs });
    const delay = Math.min(350, Math.max(0, Math.round(cfg.btDelayMs)));
    if (delay <= 0 || video.paused) {
      // Clear any queued delayed frames on pause/seek so the new frame shows immediately
      while (delayQ.length) delayQ.shift()!.frame.close();
      try { ctrl.enqueue(vf); } catch { vf.close(); }
    } else {
      // Bound queue depth to avoid holding excessive GPU textures (~20 frames max)
      while (delayQ.length >= 20) delayQ.shift()!.frame.close();
      delayQ.push({ emitAt: now + delay, frame: vf });
      flushDelayed(now);
    }
  };

  const vAny = video as HTMLVideoElement & {
    requestVideoFrameCallback?: (cb: () => void) => number;
    cancelVideoFrameCallback?: (id: number) => void;
  };

  const onVideoFrame = () => {
    if (stopped) return;
    renderFrame(false);
    if (vAny.requestVideoFrameCallback) rvfcId = vAny.requestVideoFrameCallback(onVideoFrame);
  };

  const onRaf = () => {
    if (stopped) return;
    flushDelayed(performance.now());
    if (!vAny.requestVideoFrameCallback) renderFrame(false);
    rafId = requestAnimationFrame(onRaf);
  };

  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    if (rafId) cancelAnimationFrame(rafId);
    if (rvfcId && vAny.cancelVideoFrameCallback) {
      try { vAny.cancelVideoFrameCallback(rvfcId); } catch { /* ignore */ }
    }
    if (idleTimer !== undefined) clearInterval(idleTimer);
    while (delayQ.length) delayQ.shift()!.frame.close();
    try { ctrl?.close(); } catch { /* ignore */ }
  };

  const frames = new ReadableStream<VideoFrame>({
    start(c) {
      ctrl = c;
      if (vAny.requestVideoFrameCallback) rvfcId = vAny.requestVideoFrameCallback(onVideoFrame);
      rafId = requestAnimationFrame(onRaf);
      // Keep paused/seeked frames fresh on the goggles (~4 fps while paused)
      idleTimer = setInterval(() => {
        if (!stopped && video.paused) renderFrame(true);
      }, 250);
      renderFrame(true);
    },
    cancel() { cleanup(); },
  });

  const capture: PanelCapture = {
    frames,
    frameRate: fps,
    timeOrigin: performance.timeOrigin,
    stop: async () => { cleanup(); },
  };

  return {
    capture,
    update(next) {
      Object.assign(cfg, next);
      renderFrame(true);
    },
    pushNow() { renderFrame(true); },
  };
}
