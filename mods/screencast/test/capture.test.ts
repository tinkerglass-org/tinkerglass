import assert from "node:assert/strict";
import { test } from "node:test";
import { recordCanvas, screenshot } from "../web/capture.ts";

test("screenshots return PNG data and report a failed canvas export", async () => {
  const png = new Blob(["png"], { type: "image/png" });
  assert.equal(await screenshot({ toBlob: (callback, type) => { assert.equal(type, "image/png"); callback(png); } }), png);
  await assert.rejects(screenshot({ toBlob: (callback) => callback(null) }), /Cannot capture a screenshot/);
});

test("canvas recordings flush their last chunk, release tracks and surface failures", async (t) => {
  let latest: FakeRecorder;
  let stopped = 0, startError = false, supported = true;
  class FakeRecorder {
    static isTypeSupported() { return supported; }
    state = "inactive";
    mimeType: string;
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onerror: (() => void) | null = null;
    onstop: (() => void) | null = null;
    constructor(_stream: MediaStream, options: { mimeType: string }) {
      latest = this;
      this.mimeType = options.mimeType;
    }
    start() {
      if (startError) throw new Error("encoder unavailable");
      this.state = "recording";
      this.ondataavailable?.({ data: new Blob(["first"]) });
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["last"]) });
      this.onstop?.();
    }
  }
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "MediaRecorder");
  Object.defineProperty(globalThis, "MediaRecorder", { configurable: true, value: FakeRecorder });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "MediaRecorder", descriptor);
    else Reflect.deleteProperty(globalThis, "MediaRecorder");
  });
  const canvas = {
    captureStream: () => ({ getTracks: () => [{ stop: () => { stopped++; } }] }) as unknown as MediaStream,
  };
  const recording = recordCanvas(canvas);
  recording.stop();
  recording.stop();
  const blob = await recording.ended;
  assert.equal(await blob.text(), "firstlast");
  assert.equal(blob.type, "video/webm;codecs=vp8");
  assert.equal(stopped, 1);

  const failed = recordCanvas(canvas);
  latest!.onerror?.();
  failed.stop();
  await assert.rejects(failed.ended, /Video recording failed/);
  assert.equal(stopped, 2);

  startError = true;
  assert.throws(() => recordCanvas(canvas), /encoder unavailable/);
  assert.equal(stopped, 3);

  supported = false;
  assert.throws(() => recordCanvas(canvas), /no supported video recording format/);
  assert.equal(stopped, 3);
  Reflect.deleteProperty(globalThis, "MediaRecorder");
  assert.throws(() => recordCanvas(canvas), /cannot record canvas video/);
});
