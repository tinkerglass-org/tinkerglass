import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate as nextTurn } from "node:timers/promises";
import { promisify } from "node:util";
import { test } from "node:test";
import type { Pipe } from "../../../host/core/src/link.ts";
import { device } from "../../../host/core/src/contract.ts";
import { DEFAULTS, portError } from "../web/settings.ts";
import { startCast, type CastOptions } from "../web/cast.ts";
import { Health } from "../web/health.ts";
import { PIXFMT, VERSION } from "../web/wire.ts";

const nal = (...b: number[]) => [0, 0, 0, 1, ...b];
const keyUnit = Uint8Array.from([...nal(0x67, 0x64, 0, 0x34, 0xac), ...nal(0x68, 0xee, 0x3c), ...nal(0x65, 0xb8, 1, 2, 3)]);
const deltaUnit = Uint8Array.from(nal(0x61, 0x9a, 4));

const be32 = (...v: number[]) => { const b = new Uint8Array(4 * v.length); v.forEach((x, i) => new DataView(b.buffer).setUint32(4 * i, x)); return b; };
const be64 = (v: number) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(v)); return b; };
function record(tag: string, ...body: Uint8Array[]): Uint8Array {
  const n = body.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(8 + n);
  new DataView(out.buffer).setUint32(0, 4 + n);
  for (let i = 0; i < 4; i++) out[4 + i] = tag.charCodeAt(i);
  let at = 8;
  for (const b of body) { out.set(b, at); at += b.length; }
  return out;
}

interface FakeBridge extends Pipe { sent: string[]; closed: boolean; fail: (e: Error) => void }

function fakeBridge(reply: (nonce: number) => Uint8Array[], chunk: number): FakeBridge {
  const queue: Uint8Array[] = [];
  let wake: (() => void) | null = null;
  let failure: Error | null = null;
  const push = (bytes: Uint8Array) => {
    for (let at = 0; at < bytes.length; at += chunk) queue.push(bytes.subarray(at, at + chunk));
    wake?.();
    wake = null;
  };
  const pipe: FakeBridge = {
    sent: [],
    closed: false,
    fail(e) { failure = e; wake?.(); wake = null; },
    async send(data) {
      const tag = String.fromCharCode(...data.subarray(4, 8));
      pipe.sent.push(tag);
      if (tag === "HELO") for (const r of reply(new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(12))) push(r);
    },
    async recv() {
      while (!queue.length) {
        if (failure) throw failure;
        if (pipe.closed) throw new Error("closed");
        await new Promise<void>((ok) => { wake = ok; });
      }
      return queue.shift()!;
    },
    async close() { pipe.closed = true; wake?.(); wake = null; },
  };
  return pipe;
}

const info = (nonce: number) => record("INFO", be32(VERSION, nonce, 1920, 1080, 30, PIXFMT.H264));
const fram = (seq: number, au: Uint8Array) => record("FRAM", be64(1_000_000 + seq * 33_000), be32(seq), au);

interface Frame { key: boolean; size: number }

function options(pipe: Pipe, frames: Frame[], want = 0): CastOptions & { enough: Promise<void> } {
  let resolve!: () => void;
  const enough = new Promise<void>((ok) => { resolve = ok; });
  if (want === 0) resolve();
  return {
    pipe, health: new Health(false), want: { format: "h264" }, enough,
    link: { launch: async () => { throw new Error("a pipe session must not launch the bridge"); } } as unknown as CastOptions["link"],
    onFrame: (d, _i, _p, au) => { frames.push({ key: !!au?.key, size: d.length }); if (frames.length >= want) resolve(); },
  };
}

test("a pipe session reassembles INFO and FRAM records from small chunks and stops with QUIT", async () => {
  const pipe = fakeBridge((nonce) => [info(nonce), fram(0, keyUnit), fram(1, deltaUnit), fram(2, deltaUnit)], 5);
  const frames: Frame[] = [];
  const o = options(pipe, frames, 3);
  const cast = await startCast(o);
  try {
    assert.deepEqual({ w: cast.info.w, h: cast.info.h, fps: cast.info.fps, pixfmt: cast.info.pixfmt }, { w: 1920, h: 1080, fps: 30, pixfmt: PIXFMT.H264 });
    await o.enough;
    assert.deepEqual(frames, [{ key: true, size: keyUnit.length }, { key: false, size: deltaUnit.length }, { key: false, size: deltaUnit.length }]);
    assert.ok(pipe.sent.includes("HELO"));
  } finally {
    await cast.stop("done");
  }
  assert.equal(await cast.ended, "done");
  assert.equal(cast.failed(), false);
  assert.equal(pipe.sent.at(-1), "QUIT");
  assert.ok(pipe.closed);
  assert.equal(o.health.snapshot().state, "ended");
});

test("a connection that dies ends the session as a network failure", async () => {
  const pipe = fakeBridge((nonce) => [info(nonce), fram(0, keyUnit)], 64);
  const cast = await startCast(options(pipe, []));
  pipe.fail(new Error("connection reset"));
  assert.equal(await cast.ended, "network: connection reset");
  assert.equal(cast.failed(), true);
});

test("a pipe read that completes after stop cannot reach the viewer", async () => {
  const pipe = fakeBridge((nonce) => [info(nonce), fram(0, keyUnit)], Infinity);
  const recv = pipe.recv, late = new EventEmitter();
  let reads = 0;
  pipe.recv = async () => reads++ < 2 ? recv() : (await once(late, "frame"))[0];
  const frames: Frame[] = [], cast = await startCast(options(pipe, frames));
  await cast.stop();
  assert.equal(late.emit("frame", fram(1, deltaUnit)), true);
  await nextTurn();
  assert.equal(frames.length, 1);
  assert.equal(cast.failed(), false);
});

test("a bridge refusing in network mode fails the start with its reason", async () => {
  const pipe = fakeBridge((nonce) => [info(nonce), record("DONE", new TextEncoder().encode("NV12 over the network needs --scale=4"))], 16);
  await assert.rejects(startCast(options(pipe, [])), /NV12 over the network needs --scale=4/);
  assert.ok(pipe.closed);
});

test("startCast needs a link or a pipe", async () => {
  await assert.rejects(startCast({ ...options(fakeBridge(() => [], 8), []), pipe: undefined, link: undefined }), /a link or a pipe/);
});

test("CLI/manifest port defaults match the device listeners", () => {
  assert.deepEqual(DEFAULTS, { port: device.screencast_net.port, discoveryPort: device.screencast_net.discovery_port });
});

test("a port setting is saved only when it is one", () => {
  for (const ok of ["1", "47800", "65535"]) assert.equal(portError(ok), null, ok);
  for (const bad of ["", "0", "65536", "080", "47800 ", "-1", "4e4", "port"]) assert.ok(portError(bad), bad);
});
