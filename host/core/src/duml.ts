// DUML framing and the ADB-enable packets (pure, no I/O). Ported from toolya's
// Rust core; the CRC tables are generated (CRC-8/MAXIM, CRC-16/KERMIT shape
// with DJI's seeds) and checked against the original test vectors.

const T8 = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x8c : c >>> 1;
    t[i] = c;
  }
  return t;
})();

const T16 = (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x8408 : c >>> 1;
    t[i] = c;
  }
  return t;
})();

export const HOST = 0x2a;
export const HOST_PC0 = 0x0a;
export const WMS = 0x1b;
export const CMDSET_WMS = 0x07;
export const AIR_BEACON_SRC = 0x48;
export const AIR_BEACON_CMD_SET = 0x00;
export const AIR_BEACON_CMD_ID = 0x81;

export function crc8(data: Uint8Array): number {
  let c = 0x77;
  for (const b of data) c = T8[(c ^ b) & 0xff];
  return c;
}

export function crc16(data: Uint8Array): number {
  let c = 0x3692;
  for (const b of data) c = (T16[(c ^ b) & 0xff] ^ (c >>> 8)) & 0xffff;
  return c;
}

/** Wrap a body: 0x55, len, ver/flags, crc8(header), body, crc16 (LE). */
export function frame(body: Uint8Array | number[]): Uint8Array {
  const n = body.length + 6;
  const out = new Uint8Array(n);
  out[0] = 0x55;
  out[1] = n & 0xff;
  out[2] = ((n >> 8) & 3) | 4;
  out[3] = crc8(out.subarray(0, 3));
  out.set(body, 4);
  const c = crc16(out.subarray(0, n - 2));
  out[n - 2] = c & 0xff;
  out[n - 1] = c >> 8;
  return out;
}

export function makePkt(dst: number, cmdSet: number, cmdId: number, payload: number[], ack: number, seq: number): Uint8Array {
  return frame([HOST, dst, seq & 0xff, (seq >> 8) & 0xff, ack, cmdSet, cmdId, ...payload]);
}

export interface DumlPort { iface: number; epOut: number; epIn: number }

export interface EnablePlan {
  handshake: Uint8Array[];
  initCount: number;
  enable: Uint8Array;
  candidates: Uint8Array[];      // only sent when scanning is allowed
  expect: string;
  ports: DumlPort[];
}

export function enablePlan(cmdId: number, scanIds: number[]): EnablePlan {
  const init = [
    [0x2a, 0x1f, 0x10, 0x27, 0x40, 0x00, 0x01],
    [0x2a, 0x5c, 0x11, 0x27, 0x40, 0x00, 0x51, 0x04],
    [0x2a, 0x9c, 0x12, 0x27, 0x42, 0x00, 0x32, 0x00],
    [0x2a, 0x9c, 0x13, 0x27, 0x42, 0x00, 0x32, 0x31, 0x31, 0x00, 0x00, 0x00],
  ];
  const handshake = init.map((b) => frame(b));
  for (let i = 0; i < 24; i++)
    handshake.push(frame([0x2a, 0xbc, 0x14 + i, 0x27, 0x40, 0x00, 0x4f, 0x01, 0x00, i, 0x00, 0x00, 0xe8, 0x03, 0x00, 0x00]));
  return {
    handshake,
    initCount: init.length,
    enable: makePkt(WMS, CMDSET_WMS, cmdId, [0x01], 0x40, 0x2711),
    candidates: scanIds.filter((c) => c !== cmdId).map((c, i) => makePkt(WMS, CMDSET_WMS, c, [0x01], 0x40, 0x2712 + i)),
    expect: "</dji>",
    // iface 4 (endpoints 0x04/0x85) answers DUML on real units; iface 1 is a fallback
    ports: [{ iface: 4, epOut: 4, epIn: 5 }, { iface: 1, epOut: 1, epIn: 1 }],
  };
}

/** Concatenate DUML payloads of a raw byte stream (frames may split the XML).
 *  A frame is 4 header bytes, 7 routing bytes (sender, receiver, seq, ack,
 *  cmd_set, cmd_id), the payload and a CRC16; only payloads are kept. */
export function reassemble(blob: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i + 4 <= blob.length) {
    if (blob[i] !== 0x55) { i++; continue; }
    const len = blob[i + 1] | ((blob[i + 2] & 0x03) << 8);
    if (len < 6 || i + len > blob.length) { i++; continue; }
    if (len < 13) { i += len; continue; }
    for (let j = i + 11; j < i + len - 2; j++) out += blob[j] >= 0x20 && blob[j] < 0x7f ? String.fromCharCode(blob[j]) : " ";
    i += len;
  }
  return out;
}

function attr(s: string, key: string): string | undefined {
  const i = s.indexOf(key);
  if (i < 0) return undefined;
  const rest = s.slice(i + key.length);
  const end = rest.indexOf('"');
  return end < 0 ? undefined : rest.slice(0, end).trim() || undefined;
}

export interface DumlFrame {
  src: number;
  dst: number;
  seq: number;
  ack: number;
  cmdSet: number;
  cmdId: number;
  payload: Uint8Array;
}

/** Decode valid CRC-verified DUML frames from a raw byte stream. */
export function parseFrames(blob: Uint8Array): DumlFrame[] {
  const frames: DumlFrame[] = [];
  let i = 0;
  while (i + 13 <= blob.length) {
    if (blob[i] !== 0x55) { i++; continue; }
    const len = blob[i + 1] | ((blob[i + 2] & 0x03) << 8);
    if (len < 13 || i + len > blob.length) { i++; continue; }
    if (crc8(blob.subarray(i, i + 3)) !== blob[i + 3]) { i++; continue; }
    const want = blob[i + len - 2] | (blob[i + len - 1] << 8);
    if (crc16(blob.subarray(i, i + len - 2)) !== want) { i++; continue; }
    frames.push({
      src: blob[i + 4],
      dst: blob[i + 5],
      seq: blob[i + 6] | (blob[i + 7] << 8),
      ack: blob[i + 8],
      cmdSet: blob[i + 9],
      cmdId: blob[i + 10],
      payload: blob.subarray(i + 11, i + len - 2),
    });
    i += len;
  }
  return frames;
}

/** parseFrames over a stream: chunks may split frames; an incomplete tail is kept for the
 *  next feed instead of being skipped. */
export class FrameSink {
  private tail = new Uint8Array(0);
  feed(chunk: Uint8Array): DumlFrame[] {
    const buf = new Uint8Array(this.tail.length + chunk.length);
    buf.set(this.tail);
    buf.set(chunk, this.tail.length);
    const frames: DumlFrame[] = [];
    let i = 0;
    while (i + 13 <= buf.length) {
      if (buf[i] !== 0x55) { i++; continue; }
      const len = buf[i + 1] | ((buf[i + 2] & 0x03) << 8);
      if (len < 13) { i++; continue; }
      if (i + len > buf.length) break;
      if (crc8(buf.subarray(i, i + 3)) !== buf[i + 3]) { i++; continue; }
      const want = buf[i + len - 2] | (buf[i + len - 1] << 8);
      if (crc16(buf.subarray(i, i + len - 2)) !== want) { i++; continue; }
      frames.push({
        src: buf[i + 4],
        dst: buf[i + 5],
        seq: buf[i + 6] | (buf[i + 7] << 8),
        ack: buf[i + 8],
        cmdSet: buf[i + 9],
        cmdId: buf[i + 10],
        payload: buf.slice(i + 11, i + len - 2),
      });
      i += len;
    }
    this.tail = buf.slice(i);
    return frames;
  }
}

/** The O4 Air Unit's 1 Hz DUML identity beacon in a single frame (src 0x48, cs 0x00, ci 0x81, "ZA530..."). */
export function airBeaconFrame(f: DumlFrame): { device: string; platform: "za530" } | null {
  if (f.src !== AIR_BEACON_SRC || f.cmdSet !== AIR_BEACON_CMD_SET || f.cmdId !== AIR_BEACON_CMD_ID) return null;
  const text = Array.from(f.payload, (b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "\0")).join("");
  const id = text.split("\0")[0]?.trim() ?? "";
  return /^ZA530/i.test(id) ? { device: id, platform: "za530" } : null;
}

/** Detect the O4 Air Unit's 1 Hz DUML identity beacon (src 0x48, cs 0x00, ci 0x81, "ZA530..."). */
export function parseAirBeacon(blob: Uint8Array): { device: string; platform: "za530" } | null {
  for (const f of parseFrames(blob)) {
    const b = airBeaconFrame(f);
    if (b) return b;
  }
  return null;
}

/* The O4 Air Unit's session-ADB primitive (contract device.json platforms.za530.adb_blackbox):
 * the stock dji_blackbox log-export command runs the client string as uid 0 inside
 * `busybox df | grep <string>`; the reply's last payload byte is system()'s rc. */
export const BLACKBOX_RC = {
  OK: 0x00,             // system() rc 0
  SHELL_RAN: 0xe8,      // the shell ran, rc != 0
  FILTERED: 0xd6,       // client string rejected by the handler
  NO_HANDLER: 0xe0,     // no handler for 19/31 on this build
  EXPORTER_BUSY: 0xd7,  // an earlier accepted start still occupies the exporter
} as const;

/** Reject client strings that would break the length-prefixed payload or the single-line shell
 *  framing (NUL truncates the length byte, CR/LF split the injected command). Single quotes are
 *  fine: the verified script write itself wraps the echoed script in them. */
export function assertSafeClientString(client: string, max: number): void {
  if (client.length === 0 || client.length > max) throw new RangeError(`client string length ${client.length} outside 1..${max}`);
  for (const ch of client)
    if (ch === "\0" || ch === "\n" || ch === "\r") throw new Error(`unsafe character in the client string: ${JSON.stringify(ch)}`);
}

export interface BlackboxCmd { dst: number; cmdSet: number; cmdId: number; ack: number }

/** The "foo;<command>" injection frame: src pc:0 (0x2a gets no reply), payload 01 02 00 <len>
 *  <string> 00 ([1]=2 is protocol v2). The "foo;" prefix defeats the handler's dedup strncmp
 *  against the stored export path. */
export function blackboxFrame(command: string, seq: number, cmd: BlackboxCmd, clientMax: number): Uint8Array {
  const client = `foo;${command}`;
  assertSafeClientString(client, clientMax);
  const s = new TextEncoder().encode(client);
  return frame([HOST_PC0, cmd.dst, seq & 0xff, (seq >> 8) & 0xff, cmd.ack, cmd.cmdSet, cmd.cmdId,
    0x01, 0x02, 0x00, s.length, ...s, 0x00]);
}

/** The 1-byte rc oracle of a reply frame: same cmd_set/cmd_id, addressed back to pc:0. */
export function blackboxRc(f: DumlFrame, cmd: BlackboxCmd): number | null {
  if (f.cmdSet !== cmd.cmdSet || f.cmdId !== cmd.cmdId || f.dst !== HOST_PC0) return null;
  return f.payload.length > 0 ? f.payload[f.payload.length - 1] : null;
}

export function blackboxRcVerdict(rc: number | null): string {
  if (rc === null) return "no reply";
  if (rc === BLACKBOX_RC.OK) return "ok";
  return {
    [BLACKBOX_RC.SHELL_RAN]: "shell ran, rc != 0",
    [BLACKBOX_RC.FILTERED]: "filtered",
    [BLACKBOX_RC.NO_HANDLER]: "no handler",
    [BLACKBOX_RC.EXPORTER_BUSY]: "exporter busy",
  }[rc] ?? `0x${rc.toString(16).padStart(2, "0")}`;
}

/** Device id and formal firmware version from the handshake answer. */
export function parseHandshake(blob: Uint8Array): { device?: string; firmware?: string; ok: boolean } {
  const latin = Array.from(blob, (b) => String.fromCharCode(b)).join("");
  for (const src of [reassemble(blob), latin]) {
    const device = attr(src, 'id="');
    const firmware = attr(src, 'formal="') ?? attr(src, 'version="');
    if (device || firmware) return { device, firmware, ok: latin.includes("</dji>") || src.includes("</dji>") };
  }
  return { ok: latin.includes("</dji>") };
}
