// Unit tests for PC Display Phone Cinema Mode (2D theater zoom, 3D Half/Full SBS geometry,
// clock formatting, and wire SBS Configure encoding).
import assert from "node:assert/strict";
import test from "node:test";
import { computeCinemaLayout, fmtClock, MONO_H, MONO_W, SBS_H, SBS_W } from "../web/cinema.ts";
import { CODEC, encode, LAYOUT, RecordReader, decode } from "../web/wire.ts";

test("2D cinema layout scales 16:9 and 2.39:1 cinemascope cleanly with theater zoom", () => {
  const full = computeCinemaLayout(1920, 1080, "2d", 100);
  assert.equal(full.layout, "mono");
  assert.equal(full.outW, MONO_W);
  assert.equal(full.outH, MONO_H);
  assert.equal(full.draws.length, 1);
  assert.deepEqual(full.draws[0], { sx: 0, sy: 0, sw: 1920, sh: 1080, dx: 0, dy: 0, dw: 1920, dh: 1080 });

  // 2.39:1 widescreen movie at 90% theater zoom -> letterboxed & centered cleanly with even dims
  const wide = computeCinemaLayout(1920, 800, "2d", 90);
  assert.equal(wide.draws[0].dw % 2, 0);
  assert.equal(wide.draws[0].dh % 2, 0);
  assert.ok(wide.draws[0].dw <= Math.round(1920 * 0.9) + 2);
  assert.ok(wide.draws[0].dx > 0 && wide.draws[0].dy > 0);
});

test("3D Half-SBS and Full-SBS split source eyes accurately onto VOP0 [0..1280) and VOP1 [1280..2560)", () => {
  const hsbs = computeCinemaLayout(1920, 1080, "hsbs", 100);
  assert.equal(hsbs.layout, "sbs");
  assert.equal(hsbs.outW, SBS_W);
  assert.equal(hsbs.outH, SBS_H);
  assert.equal(hsbs.draws.length, 2);
  assert.equal(hsbs.draws[0].sx, 0);
  assert.equal(hsbs.draws[0].sw, 960);
  assert.equal(hsbs.draws[1].sx, 960);
  assert.equal(hsbs.draws[1].sw, 960);
  assert.equal(hsbs.draws[0].dx, 0);
  assert.equal(hsbs.draws[1].dx, 1280);
  assert.equal(hsbs.draws[0].dw, 1280);
  assert.equal(hsbs.draws[0].dh, 720);

  // Full-SBS 3840x1080 at 90% zoom keeps left/right eye centered symmetrically inside each 1280x720 eye
  const fsbs = computeCinemaLayout(3840, 1080, "fsbs", 90);
  assert.equal(fsbs.draws[0].sw, 1920);
  assert.equal(fsbs.draws[1].sx, 1920);
  assert.equal(fsbs.draws[1].dx - fsbs.draws[0].dx, 1280);
  assert.ok(fsbs.draws[0].dw < 1280 && fsbs.draws[0].dh < 720);
});

test("fmtClock formats durations cleanly", () => {
  assert.equal(fmtClock(0), "0:00");
  assert.equal(fmtClock(65), "1:05");
  assert.equal(fmtClock(3661), "1:01:01");
  assert.equal(fmtClock(NaN), "0:00");
});

test("wire.ts encodes LAYOUT.SBS configure records cleanly", () => {
  const rec = encode.configure("cinema", CODEC.H264, LAYOUT.SBS);
  const rr = new RecordReader();
  const envs = rr.push(rec);
  assert.equal(envs.length, 1);
  // Decode doesn't unpack client->bridge configure body, just ensures valid length-prefixed framing
  assert.ok(envs[0].length > 8);
  assert.equal(decode(envs[0]).type, "unknown");
});
