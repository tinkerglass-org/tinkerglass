// The panel's side of a screen capture (device/sdk/panel.ts) when the browser refuses its frames.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { connectPanel } from "../../../device/sdk/panel.ts";

async function capturing(t: TestContext) {
  const listeners = new Map<string, (event: unknown) => void>(), parent = {};
  class Frame { timestamp = 0; close() {} }
  const globals = {
    window: { parent, addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn), removeEventListener() {} },
    VideoFrame: Frame, ImageBitmap: class {},
  };
  for (const [key, value] of Object.entries(globals)) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => saved ? Object.defineProperty(globalThis, key, saved) : Reflect.deleteProperty(globalThis, key));
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: Record<string, unknown>[] = [];
  const port = {
    onmessage: null as unknown as (event: unknown) => void, onmessageerror: null as unknown as () => void, start() {}, close() {},
    postMessage(m: Record<string, unknown>) {
      sent.push(m);
      if (m.method === "capture.start") queueMicrotask(() => port.onmessage({ data: { version: 1, id: m.id, ok: true, result: { frameRate: 60, timeOrigin: 0 } } }));
    },
  };
  const connecting = connectPanel();
  listeners.get("message")!({ source: parent, ports: [port], data: { type: "tinkerglass-panel", version: 1, manifest: { id: "m", name: "M", version: "1.0.0" } } });
  const capture = await (await connecting).capture.start({ fps: 60, width: 1920, height: 1080 });
  const id = sent.find((m) => m.method === "capture.start")!.params as { capture: number };
  return { port, sent, capture, frame: () => port.onmessage({ data: { version: 1, event: "capture.frame", capture: id.capture, frame: new Frame() } }),
    closed: () => sent.some((m) => m.method === "panel.close"), asked: () => sent.filter((m) => m.event === "capture.bitmap").length };
}

test("an app that does not answer the bitmap request ends the capture", async (t) => {
  const p = await capturing(t);
  for (let i = 0; i < 4; i++) p.port.onmessageerror();
  assert.equal(p.asked(), 4);
  t.mock.timers.tick(4999);
  assert.equal(p.closed(), false);
  t.mock.timers.tick(1);
  assert.equal(p.closed(), true);
  assert.equal((await p.capture.frames.getReader().read()).done, true);
});

test("a frame after the bitmap request keeps the capture", async (t) => {
  const p = await capturing(t);
  p.port.onmessageerror();
  p.frame();
  t.mock.timers.tick(60_000);
  assert.equal(p.closed(), false);
});
