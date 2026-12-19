import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BLACKBOX_RC, FrameSink, airBeaconFrame, assertSafeClientString, blackboxFrame, blackboxRc,
  blackboxRcVerdict, crc16, crc8, enablePlan, makePkt, parseAirBeacon, parseFrames, parseHandshake,
  reassemble, frame, type DumlFrame,
} from "../src/duml.ts";
import { blackboxUnlock, device } from "../src/contract.ts";

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

test("ADB-enable packet matches the vector verified on fw 01.00.1600", () => {
  assert.equal(hex(makePkt(0x1b, 0x07, 0x64, [0x01], 0x40, 0x2711)), "550e04662a1b112740076401349d");
});

test("CRC tables match the original toolya tables", () => {
  // first entries of toolya core T8/T16
  assert.equal(crc8(new Uint8Array([])), 0x77);
  const t8 = [0x00, 0x5e, 0xbc, 0xe2, 0x61, 0x3f, 0xdd, 0x83];
  for (let i = 0; i < t8.length; i++) {
    // crc8 with seed s over [b] = T8[s ^ b]; choose b so that s ^ b = i
    assert.equal(crc8(new Uint8Array([0x77 ^ i])), t8[i]);
  }
  assert.equal(crc16(new Uint8Array([0x92 ^ 1])) ^ (0x3692 >> 8), 0x1189);
});

test("enable plan: handshake of 28 frames, known cmd_id first, no candidates unless scanning", () => {
  const p = enablePlan(100, []);
  assert.equal(p.handshake.length, 28);
  assert.equal(p.enable[10], 100);
  assert.equal(p.candidates.length, 0);
  const s = enablePlan(100, [100, 101, 102]);
  assert.deepEqual(s.candidates.map((c) => c[10]), [101, 102]);
});

test("parses the firmware version from a fragmented handshake answer", () => {
  const xml = '<dji><device id="wm170" formal="01.00.1600"/></dji>';
  const bytes = new TextEncoder().encode(xml);
  const hdr = [0x1b, 0x2a, 0x10, 0x27, 0x80, 0x00, 0x01];   // routing bytes of a reply
  const a = frame([...hdr, ...bytes.subarray(0, 20)]);
  const b = frame([...hdr, ...bytes.subarray(20)]);
  const blob = new Uint8Array([...a, ...b]);
  assert.match(reassemble(blob), /formal="01\.00\.1600"/);
  const r = parseHandshake(blob);
  assert.equal(r.firmware, "01.00.1600");
  assert.equal(r.device, "wm170");
});

test("detects the O4 Air Unit 1 Hz DUML identity beacon (ZA530)", () => {
  const payload = [...new TextEncoder().encode("ZA530"), 0x00, 0x00, 0x02, 0x08];
  const beacon = frame([0x48, 0x2a, 0x01, 0x00, 0x00, 0x00, 0x81, ...payload]);
  const frames = parseFrames(beacon);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].src, 0x48);
  assert.equal(frames[0].cmdSet, 0x00);
  assert.equal(frames[0].cmdId, 0x81);
  assert.deepEqual(parseAirBeacon(beacon), { device: "ZA530", platform: "za530" });
  const corrupted = new Uint8Array(beacon);
  corrupted[corrupted.length - 1] ^= 0xff;
  assert.equal(parseAirBeacon(corrupted), null);
});

test("blackbox injection frames match the vectors verified live on O4 build 29696", () => {
  const bb = blackboxUnlock("za530");
  assert.ok(bb);
  // frozen vectors of the live-verified reference codec (src 0x0a, dst 0x1d, ack 0x40,
  // 0x19/0x31, payload 01 02 00 <len> <foo;cmd> 00, seq 0x2712)
  assert.equal(hex(blackboxFrame("foo", 0x2712, bb, bb.clientMax)),
    "551904e40a1d122740193101020007666f6f3b666f6f003804");
  const script = `setprop service.adb.root 1;setprop sys.usb.config none;sleep 2;setprop sys.usb.config ${device.usb.config_adb_air}`;
  const write = `mkdir -p /data/dji;echo '${script}' > ${bb.scriptPath}`;
  assert.equal(hex(blackboxFrame(write, 0x2712, bb, bb.clientMax)),
    "55bd04310a1d1227401931010200ab666f6f3b6d6b646972202d70202f646174612f646a693b6563686f202773657470726f70207365727" +
    "66963652e6164622e726f6f7420313b73657470726f70207379732e7573622e636f6e666967206e6f6e653b736c65657020323b7365747072" +
    "6f70207379732e7573622e636f6e66696720726e6469732c6d6173735f73746f726167652c62756c6b2c61636d2c61646227203e202f64617" +
    "4612f646a692f626f6f742d6164622e73680048f4");
  assert.ok(`foo;${write}`.length <= bb.clientMax, "the write fits the verified client budget");
});

test("the client string guard rejects unsafe and over-length strings", () => {
  assertSafeClientString("foo;test 1", 249);
  assert.throws(() => assertSafeClientString("foo\0bar", 249), /unsafe character/);
  assert.throws(() => assertSafeClientString("foo\nbar", 249), /unsafe character/);
  assert.throws(() => assertSafeClientString("foo\rbar", 249), /unsafe character/);
  assert.throws(() => assertSafeClientString("", 249), /RangeError/);
  assert.throws(() => assertSafeClientString("a".repeat(250), 249), /RangeError/);
});

test("blackboxRc accepts only 19/31 replies addressed to pc:0; rc is the last payload byte", () => {
  const bb = blackboxUnlock("za530")!;
  const f = (over: Partial<DumlFrame>): DumlFrame =>
    ({ src: 0x1d, dst: 0x0a, seq: 1, ack: 0x40, cmdSet: 0x19, cmdId: 0x31, payload: new Uint8Array([0x00]), ...over });
  assert.equal(blackboxRc(f({}), bb), BLACKBOX_RC.OK);
  assert.equal(blackboxRc(f({ payload: new Uint8Array([0x01, 0xe8]) }), bb), BLACKBOX_RC.SHELL_RAN);
  assert.equal(blackboxRc(f({ cmdSet: 0x07 }), bb), null);
  assert.equal(blackboxRc(f({ dst: 0x2a }), bb), null);
  assert.equal(blackboxRc(f({ payload: new Uint8Array(0) }), bb), null);
  assert.equal(blackboxRcVerdict(null), "no reply");
  assert.equal(blackboxRcVerdict(BLACKBOX_RC.EXPORTER_BUSY), "exporter busy");
});

test("FrameSink keeps a split frame's tail for the next feed and skips garbage", () => {
  const payload = [...new TextEncoder().encode("ZA530"), 0x00];
  const beacon = frame([0x48, 0x2a, 0x01, 0x00, 0x00, 0x00, 0x81, ...payload]);
  const sink = new FrameSink();
  const half = Math.floor(beacon.length / 2);
  assert.deepEqual(sink.feed(beacon.subarray(0, half)), []);
  const frames = sink.feed(beacon.subarray(half));
  assert.equal(frames.length, 1);
  assert.equal(airBeaconFrame(frames[0])?.device, "ZA530");
  const sink2 = new FrameSink();
  const junk = new Uint8Array([0xde, 0xad, ...beacon, 0x00, ...beacon]);
  assert.equal(sink2.feed(junk).length, 2);
});
