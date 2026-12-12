// What `tg screencast` does with its output when the session ends: nothing is left unwritten,
// and a sink that broke is reported.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, constants, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { finished } from "node:stream/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeSink, screencast, type ScreencastOpts } from "../src/screencast.ts";
import { PIXFMT, type Info } from "../../../mods/screencast/web/wire.ts";
import { accessUnits } from "../../../mods/screencast/web/replay.ts";

const info = { w: 1920, h: 1080, fps: 30, pixfmt: PIXFMT.H264 } as Info;

test("closing a file sink waits until everything is on disk", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "tg-sink-")), "out.h264");
  const o: ScreencastOpts = { want: { format: "h264" }, sink: "file", file, log: () => {} };
  const sink = makeSink(o, info, () => assert.fail("no failure expected"), () => {});
  const chunk = Buffer.alloc(1 << 20, 7);
  for (let i = 0; i < 8; i++) sink.stream.write(chunk);
  await sink.close();
  assert.equal(readFileSync(file).length, 8 << 20);
});

test("a file that cannot be created is a failure", async () => {
  const fails: string[] = [];
  const o: ScreencastOpts = { want: { format: "h264" }, sink: "file", file: "/nonexistent-dir/out.h264", log: () => {} };
  const sink = makeSink(o, info, (w) => fails.push(w), () => {});
  await sink.close();
  assert.equal(fails.length, 1);
  assert.match(fails[0], /nonexistent-dir/);
});

test("a missing ffplay is a failure, not a normal stop", async () => {
  const fails: string[] = [], stops: string[] = [];
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    const sink = makeSink({ want: { format: "h264" }, sink: "ffplay", log: () => {} }, info, (w) => fails.push(w), (w) => stops.push(w));
    await sink.close();
  } finally { process.env.PATH = path; }
  assert.equal(fails.length, 1);
  assert.match(fails[0], /ffplay/);
  assert.deepEqual(stops, []);
});

test("a missing ffmpeg is a failure, not a successful capture", async () => {
  const fails: string[] = [], stops: string[] = [];
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    const sink = makeSink({ want: { format: "h264" }, sink: "record", file: "capture.mp4", log: () => {} }, info, (w) => fails.push(w), (w) => stops.push(w));
    await sink.close();
  } finally { process.env.PATH = path; }
  assert.equal(fails.length, 1);
  assert.match(fails[0], /ffmpeg.*install ffmpeg/);
  assert.deepEqual(stops, []);
});

test("capture preflight rejects remote paths and existing outputs before connecting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-capture-"));
  const existing = join(dir, "existing.mp4");
  writeFileSync(existing, "keep");
  const opts = (file: string): ScreencastOpts => ({
    want: { format: "h264" }, sink: "record", file, host: "127.0.0.1:1", log: () => {},
  });
  try {
    await assert.rejects(screencast(opts("udp://127.0.0.1:9999")), /local file path/);
    await assert.rejects(screencast(opts(existing)), /output already exists/);
    assert.equal(readFileSync(existing, "utf8"), "keep");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("capture preflight checks ffmpeg before connecting", async () => {
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    await assert.rejects(screencast({
      want: { format: "h264" }, sink: "record", file: "capture.mp4", host: "127.0.0.1:1", log: () => {},
    }), /ffmpeg:.*install ffmpeg/);
  } finally { process.env.PATH = path; }
});

const ffmpeg = { skip: spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status !== 0 ? "ffmpeg not installed (nix develop)" : false };

test("ffmpeg saves playable H.264 and NV12 recordings and PNG screenshots", ffmpeg, async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-capture-"));
  try {
    const raw = Buffer.alloc(16 * 16 * 3 / 2 * 30, 128);
    const h264 = execFileSync("ffmpeg", ["-loglevel", "error", "-f", "rawvideo", "-pixel_format", "nv12",
      "-video_size", "16x16", "-framerate", "30", "-i", "pipe:0", "-c:v", "libx264", "-tune", "zerolatency", "-f", "h264", "pipe:1"], { input: raw });
    for (const [pixfmt, bytes] of [[PIXFMT.NV12, raw], [PIXFMT.H264, h264]] as const) {
      for (const mode of ["record", "screenshot"] as const) {
        const file = join(dir, `${pixfmt}-${mode}.${mode === "record" ? "mp4" : "png"}`);
        const fails: string[] = [];
        const sink = makeSink({ want: { format: pixfmt === PIXFMT.H264 ? "h264" : "nv12" }, sink: mode, file, log: () => {} },
          { ...info, pixfmt, w: 16, h: 16 }, (why) => fails.push(why), () => {});
        const frames = pixfmt === PIXFMT.H264 ? accessUnits(bytes)
          : Array.from({ length: 30 }, (_, n) => bytes.subarray(n * 384, (n + 1) * 384));
        for (const frame of mode === "screenshot" ? frames.slice(0, 1) : frames) {
          sink.stream.write(frame);
          await new Promise((resolve) => setTimeout(resolve, 1000 / 30));
        }
        await sink.close();
        assert.deepEqual(fails, []);
        const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-count_frames", "-show_streams", "-of", "json", file], { encoding: "utf8" }));
        const stream = probe.streams[0];
        assert.equal(stream.width, 16);
        assert.equal(stream.height, 16);
        assert.equal(Number(stream.nb_read_frames), mode === "record" ? 30 : 1);
        assert.equal(stream.codec_name, mode === "record" ? "h264" : "png");
        if (mode === "record") assert.ok(Math.abs(Number(stream.duration) - 1) < 0.1, stream.duration);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ffmpeg reports invalid output and refuses to overwrite an existing file", ffmpeg, async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-capture-"));
  try {
    for (const name of ["existing.mp4", "missing/out.mp4"]) {
      const file = join(dir, name);
      if (name === "existing.mp4") writeFileSync(file, "keep");
      const fails: string[] = [];
      const sink = makeSink({ want: { format: "nv12" }, sink: "record", file, log: () => {} },
        { ...info, pixfmt: PIXFMT.NV12, w: 16, h: 16 }, (why) => fails.push(why), () => {});
      sink.stream.write(Buffer.alloc(16 * 16 * 3 / 2, 128));
      await sink.close();
      assert.ok(fails.some((why) => /ffmpeg exited with/.test(why)), fails.join("\n"));
    }
    assert.equal(readFileSync(join(dir, "existing.mp4"), "utf8"), "keep");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("screenshot refuses to overwrite a numeric-pattern filename", ffmpeg, async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-capture-"));
  const file = join(dir, "capture%03d.png");
  try {
    writeFileSync(file, "keep");
    const fails: string[] = [];
    const sink = makeSink({ want: { format: "nv12" }, sink: "screenshot", file, log: () => {} },
      { ...info, pixfmt: PIXFMT.NV12, w: 16, h: 16 }, (why) => fails.push(why), () => {});
    sink.stream.write(Buffer.alloc(16 * 16 * 3 / 2, 128));
    await sink.close();
    assert.ok(fails.some((why) => /ffmpeg exited with/.test(why)), fails.join("\n"));
    assert.equal(readFileSync(file, "utf8"), "keep");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("screencast subcommands reject missing files, invalid durations and conflicting outputs", async () => {
  await import("../src/commands.ts");
  const { commands } = await import("../src/registry.ts");
  const run = (subcommand: string, pos: string[], flags: Record<string, string | true> = {}) => {
    const cmd = `screencast${subcommand ? ` ${subcommand}` : ""}`;
    return commands[cmd]!.run({ cmd, pos, flags: new Map(Object.entries(flags)), json: false }, () => {});
  };
  for (const mode of ["record", "screenshot"]) {
    await assert.rejects(run(mode, []), /needs one output file/);
    await assert.rejects(run(mode, ["a", "b"]), /needs one output file/);
    for (const flag of ["out", "stdout", "tcp"])
      await assert.rejects(run(mode, ["out.mp4"], { [flag]: true }), /takes a file argument/);
  }
  for (const flag of ["record", "screenshot"])
    await assert.rejects(run("", [], { [flag]: true }), new RegExp(`--${flag} moved to tg screencast ${flag}`));
  await assert.rejects(run("record", ["out.mp4"], { duration: true }), /--duration needs a value/);
  for (const duration of ["0", "-1", "NaN", "Infinity", "2147484"])
    await assert.rejects(run("record", ["out.mp4"], { duration }), /--duration must be positive seconds/);
  await assert.rejects(run("", [], { duration: "1" }), /--duration goes with tg screencast record/);
  await assert.rejects(run("screenshot", ["out.png"], { duration: "1" }), /--duration goes with tg screencast record/);
});

/** The fake players are shell scripts found through a `:`-separated PATH: POSIX only. */
const posix = { skip: process.platform === "win32" };

/** An `ffplay` on PATH that runs `body` (sh) instead of the player. */
function fakePlayer(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "tg-ffplay-"));
  writeFileSync(join(dir, "ffplay"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return dir;
}

async function withPlayer(body: string, run: (sink: ReturnType<typeof makeSink>, fails: string[], stops: string[]) => Promise<void>) {
  const fails: string[] = [], stops: string[] = [];
  const path = process.env.PATH;
  process.env.PATH = `${fakePlayer(body)}:${path}`;
  try {
    await run(makeSink({ want: { format: "h264" }, sink: "ffplay", log: () => {} }, info, (w) => fails.push(w), (w) => stops.push(w)), fails, stops);
  } finally { process.env.PATH = path; }
}

test("a player that fails (no display) is a failure", posix, async () => {
  await withPlayer("exit 1", async (sink, fails, stops) => {
    await new Promise((ok) => setTimeout(ok, 300));
    await sink.close();
    assert.deepEqual(stops, []);
    assert.equal(fails.length, 1);
    assert.match(fails[0], /exited with 1/);
  });
});

test("a player closed by the user is a normal stop", posix, async () => {
  await withPlayer("exit 0", async (sink, fails, stops) => {
    await new Promise((ok) => setTimeout(ok, 300));
    await sink.close();
    assert.deepEqual(fails, []);
    assert.deepEqual(stops, ["ffplay closed"]);
  });
});

test("closing the player sink lets it read everything before it ends", posix, async () => {
  const out = join(mkdtempSync(join(tmpdir(), "tg-sink-")), "played");
  await withPlayer(`sleep 0.3; cat > ${out}`, async (sink, fails, stops) => {
    const chunk = Buffer.alloc(1 << 20, 3);
    for (let i = 0; i < 4; i++) sink.stream.write(chunk);
    await sink.close();
    assert.deepEqual(fails, []);
    assert.deepEqual(stops, []);
  });
  assert.equal(readFileSync(out).length, 4 << 20);
});

test("a player that fails while it plays what was left is a failure", posix, async () => {
  await withPlayer("cat > /dev/null; exit 1", async (sink, fails, stops) => {
    sink.stream.write(Buffer.alloc(1 << 16, 1));
    await sink.close();
    assert.deepEqual(stops, []);
    assert.equal(fails.length, 1);
    assert.match(fails[0], /exited with 1/);
  });
});

test("a recording not written out in time is a failure, not a clean end", posix, async () => {
  // a FIFO nobody reads: the file's open, and so its flush, cannot finish
  const fifo = join(mkdtempSync(join(tmpdir(), "tg-sink-")), "out.h264");
  execFileSync("mkfifo", [fifo]);
  const fails: string[] = [];
  const sink = makeSink({ want: { format: "h264" }, sink: "file", file: fifo, log: () => {} }, info, (w) => fails.push(w), () => {});
  sink.stream.write(Buffer.alloc(16, 1));
  await sink.close();
  assert.equal(fails.length, 1);
  assert.match(fails[0], /not written out/);
  const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);   // lets the pending open finish
  await finished(sink.stream).catch(() => {});
  closeSync(reader);
});
