// PC Display wire protocol: the spec, the generated files, and the generated TypeScript layout
// against the real C bridge (host build with the null decoder: every access unit is "shown").
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import spec from "../../../mods/pcdisplay/protocol.json" with { type: "json" };
import * as P from "../../../mods/pcdisplay/web/proto.ts";
import { genProtoC, genProtoRs, genProtoTs, loadProtocol, PROTO_C, PROTO_RS_IN_PC, PROTO_TS } from "../src/genproto.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TMP = mkdtempSync(join(tmpdir(), "proto-"));
let bridge: ChildProcess | undefined;
after(() => { bridge?.kill("SIGKILL"); rmSync(TMP, { recursive: true, force: true }); });

const hasCc = spawnSync("cc", ["--version"]).status === 0;

test("generated files are up to date", () => {
  assert.equal(readFileSync(join(REPO, PROTO_C), "utf8"), genProtoC(), `${PROTO_C}: run ./tg build`);
  assert.equal(readFileSync(join(REPO, PROTO_TS), "utf8"), genProtoTs(), `${PROTO_TS}: run ./tg build`);
});

// CI sets TG_PC_CHECKOUT to a fresh eyepiece-pc clone (a difference is a warning there)
test("eyepiece-pc's copy of the protocol is current", { skip: !process.env.TG_PC_CHECKOUT && "TG_PC_CHECKOUT not set" }, () => {
  const p = join(process.env.TG_PC_CHECKOUT!, PROTO_RS_IN_PC);
  assert.equal(readFileSync(p, "utf8"), genProtoRs(), `${p}: run ./tg build --pc=<eyepiece-pc checkout>`);
});

test("layouts: offsets follow the field sizes", () => {
  const p = loadProtocol();
  const pose = p.structs.find((s) => s.name === "ep_pose_t")!;
  assert.deepEqual(pose.fields.map((f) => [f.name, f.offset]),
    [["t_dev_us", 0], ["yaw_deg", 8], ["pitch_deg", 12], ["roll_deg", 16], ["active", 20], ["source", 21], ["rsv", 22]]);
  assert.equal(P.ep_frame_t.dropped, 36);
  assert.match(genProtoRs(p), /pub mod ep_pose_t \{\n {4}pub const SIZE: usize = 24;/);
});

test("broken specs are refused", () => {
  const bad = (edit: (s: any) => void, msg: RegExp) => {
    const s = structuredClone(spec);
    edit(s);
    assert.throws(() => loadProtocol(s), msg);
  };
  bad((s) => { s.structs[1].size = 13; }, /adds up to 12 bytes, not 13/);
  bad((s) => { s.structs[1].fields.splice(1, 1); }, /not aligned|adds up/);
  bad((s) => { s.messages[1].id = s.messages[0].id; }, /duplicate id/);
  bad((s) => { s.messages[0].dir = "goggles"; }, /ids are < 0x80/);
  bad((s) => { s.consts.push({ ...s.consts[0] }); }, /duplicate name/);
  bad((s) => { s.consts[0].value = 256; }, /does not fit u8/);
});

test("the C compiler sees the spec's layout (static asserts in proto.h)", { skip: !hasCc && "no cc" }, () => {
  const src = join(TMP, "layout.c");
  writeFileSync(src, '#include "proto.h"\nint main(void) { return 0; }\n');
  execFileSync("cc", ["-std=gnu11", "-Wall", "-Werror", "-fsyntax-only", "-I", join(REPO, "mods/pcdisplay/bridge"), src]);
});

// ---- the TypeScript layout against the C bridge ----

function msg(type: number, payload: Uint8Array, flags = 0): Buffer {
  const b = Buffer.alloc(P.ep_hdr_t.size + payload.length);
  b[P.ep_hdr_t.magic0] = P.EP_MAGIC0; b[P.ep_hdr_t.magic1] = P.EP_MAGIC1;
  b[P.ep_hdr_t.type] = type; b[P.ep_hdr_t.flags] = flags;
  b.writeUInt32LE(payload.length, P.ep_hdr_t.len);
  b.set(payload, P.ep_hdr_t.size);
  return b;
}

async function freePort(): Promise<number> {
  return new Promise((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => ok(typeof a === "object" && a ? a.port : 0));
    });
  });
}

async function connect(port: number): Promise<Socket> {
  for (let i = 0; i < 100; i++) {
    const s = await new Promise<Socket | null>((ok) => {
      const c = new Socket();
      c.once("connect", () => ok(c)).once("error", () => { c.destroy(); ok(null); });
      c.connect(port, "127.0.0.1");
    });
    if (s) return s;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("bridge not listening");
}

test("TypeScript offsets match the C bridge", { skip: !hasCc && "no cc", timeout: 60_000 }, async () => {
  const exe = join(TMP, "pcdisplay_bridge_host");
  execFileSync(join(REPO, "mods/pcdisplay/bridge/build.sh"), ["host", TMP], { stdio: "ignore" });
  const port = await freePort();
  // -N: null decoder (every access unit reported as shown), -H: no head tracking (no bus)
  bridge = spawn(exe, ["-N", "-H", "-p", String(port), "-l", "-"], {
    env: { ...process.env, TG_RUN_DIR: TMP }, stdio: "ignore",
  });
  const sock = await connect(port);
  const got = new Map<number, Buffer>();
  const logs: string[] = [];
  let buf = Buffer.alloc(0);
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= P.ep_hdr_t.size) {
      const len = buf.readUInt32LE(P.ep_hdr_t.len);
      if (buf.length < P.ep_hdr_t.size + len) break;
      assert.equal(buf[P.ep_hdr_t.magic0], P.EP_MAGIC0);
      const type = buf[P.ep_hdr_t.type], p = buf.subarray(P.ep_hdr_t.size, P.ep_hdr_t.size + len);
      if (type === P.EP_LOG) logs.push(p.toString("utf8"));
      else got.set(type, Buffer.from(p));
      buf = buf.subarray(P.ep_hdr_t.size + len);
    }
  });
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(ok(), `timed out; logs: ${logs.join(" | ")}`);
  };

  // EP_INFO arrives on connect
  await until(() => got.has(P.EP_INFO));
  const info = got.get(P.EP_INFO)!;
  assert.equal(info.length, P.ep_info_t.size);
  assert.equal(info.readUInt32LE(P.ep_info_t.version), P.EP_VERSION);
  assert.equal(info.readUInt16LE(P.ep_info_t.fb_w), 1920);
  assert.equal(info.readUInt16LE(P.ep_info_t.fb_h), 1080);

  // EP_STREAM: the bridge logs what it understood
  const st = Buffer.alloc(P.ep_stream_t.size);
  st.writeUInt16LE(1280, P.ep_stream_t.width); st.writeUInt16LE(720, P.ep_stream_t.height);
  st[P.ep_stream_t.codec] = P.EP_CODEC_HEVC; st[P.ep_stream_t.fps] = 50; st[P.ep_stream_t.layout] = P.EP_LAYOUT_MONO;
  sock.write(msg(P.EP_STREAM, st));
  await until(() => logs.some((l) => l.includes("stream: 1280x720 HEVC @50 fps")));

  // EP_PING → EP_PONG echoes the PC time
  const ping = Buffer.alloc(P.ep_ping_t.size);
  ping.writeBigUInt64LE(0x0102030405n, P.ep_ping_t.t_pc_us);
  sock.write(msg(P.EP_PING, ping));
  await until(() => got.has(P.EP_PONG));
  const pong = got.get(P.EP_PONG)!;
  assert.equal(pong.length, P.ep_pong_t.size);
  assert.equal(pong.readBigUInt64LE(P.ep_pong_t.t_pc_us), 0x0102030405n);
  assert.ok(pong.readBigUInt64LE(P.ep_pong_t.t_dev_us) > 0n);

  // EP_VIDEO (a keyframe) → EP_FRAME echoes the pts
  const au = Buffer.from([0, 0, 0, 1, 0x26, 0x01, 0xaf]);
  const v = Buffer.alloc(P.ep_video_t.size + au.length);
  v.writeBigUInt64LE(777777n, P.ep_video_t.pts_us); v[P.ep_video_t.codec] = P.EP_CODEC_HEVC;
  au.copy(v, P.ep_video_t.size);
  sock.write(msg(P.EP_VIDEO, v, P.EP_FLAG_KEY));
  await until(() => got.has(P.EP_FRAME));
  const fr = got.get(P.EP_FRAME)!;
  assert.equal(fr.length, P.ep_frame_t.size);
  assert.equal(fr.readBigUInt64LE(P.ep_frame_t.pts_us), 777777n);
  assert.ok(fr.readBigUInt64LE(P.ep_frame_t.t_shown_us) >= fr.readBigUInt64LE(P.ep_frame_t.t_recv_us));
  assert.equal(fr.readUInt32LE(P.ep_frame_t.dropped), 0);

  // EP_CTRL quit: the bridge exits by itself
  const exited = new Promise<number | null>((ok) => bridge!.once("exit", (c) => ok(c)));
  sock.write(msg(P.EP_CTRL, Uint8Array.of(P.EP_OP_QUIT)));
  assert.equal(await exited, 0);
  sock.destroy();
});
