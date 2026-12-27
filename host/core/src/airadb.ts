// Session ADB on an air unit over DUML (the O4 Air Unit, platforms.<id>.adb_unlock). An air unit
// does not answer the goggles' handshake; it emits a 1 Hz DUML identity beacon. We identify it by
// that beacon, gate on read-only recon probes (a build this was not verified on is left untouched),
// refuse when the target path already holds a foreign script, stage one inert script in DJI's data
// dir, verify it landed, and run it. The script re-toggles
// sys.usb.config on the device, so the DUML pipe drops mid-run and no reply is the expected
// outcome; a power cycle restores the stock USB composition.
//
// NOT re-validated on za530 hardware in this port: the frame format, rc oracle, recon set and
// script are carried over unchanged from the hardware-validated procedure (see docs/safety.md).
import { blackboxServiceFrame } from "./duml.ts";
import { parseDumlFrames, type DumlFrame } from "./blackbox.ts";
import { crc16, crc8 } from "./duml.ts";
import { beaconPlatforms, type AdbUnlockConfig, type BlackboxConfig } from "./contract.ts";
import { sleep } from "./device.ts";

/** dji_blackbox reply status bytes (the reply's LAST payload byte is system()'s rc on an air unit;
 *  the handheld goggles' dji_blackbox reports it in the first byte instead — see blackbox.ts). */
export const AIR_RC = {
  OK: 0x00,             // system() rc 0
  SHELL_RAN: 0xe8,      // the shell ran, rc != 0
  FILTERED: 0xd6,       // client string rejected by the handler
  NO_HANDLER: 0xe0,     // no handler for this cmd_set/cmd_id on this build
  EXPORTER_BUSY: 0xd7,  // an earlier accepted start still occupies the exporter
} as const;

export function airRcVerdict(rc: number | null): string {
  if (rc === null) return "no reply";
  return ({
    [AIR_RC.OK]: "ok",
    [AIR_RC.SHELL_RAN]: "shell ran, rc != 0",
    [AIR_RC.FILTERED]: "filtered",
    [AIR_RC.NO_HANDLER]: "no handler",
    [AIR_RC.EXPORTER_BUSY]: "exporter busy",
  } as Record<number, string>)[rc] ?? `0x${rc.toString(16).padStart(2, "0")}`;
}

/** A single frame's bytes pass the DUML header crc8 and body crc16, so a torn or corrupt frame is
 *  never acted on (an incomplete tail is kept for the next read). Returns the complete frames and
 *  the leftover bytes. */
export function crcFrames(blob: Uint8Array): { frames: DumlFrame[]; tail: Uint8Array } {
  let i = 0;
  const whole: number[] = [];
  const good: Uint8Array[] = [];
  while (i + 4 <= blob.length) {
    if (blob[i] !== 0x55) { i++; continue; }
    // a stray 0x55 (a read that started mid-frame) fails the header crc8 and is skipped at once,
    // so its length field cannot hold back the frames behind it
    if (crc8(blob.subarray(i, i + 3)) !== blob[i + 3]) { i++; continue; }
    const len = blob[i + 1] | ((blob[i + 2] & 0x03) << 8);
    if (len < 13) { i++; continue; }
    if (i + len > blob.length) break;   // an incomplete frame: keep it for the next read
    const f = blob.subarray(i, i + len);
    if (crc16(f.subarray(0, len - 2)) === (f[len - 2] | (f[len - 1] << 8))) { whole.push(i); good.push(f); i += len; } else { i++; }
  }
  const tailStart = whole.length ? whole[whole.length - 1] + good[good.length - 1].length : i;
  return { frames: good.flatMap((g) => parseDumlFrames(g)), tail: Uint8Array.from(blob.subarray(tailStart)) };
}

/** The device id when this frame is the unit's identity beacon (sender/cmd_set/cmd_id match and the
 *  payload text starts with the configured prefix), else null. */
export function beaconDevice(f: DumlFrame, beacon: AdbUnlockConfig["beacon"]): string | null {
  if (f.sender !== beacon.sender || f.cmdSet !== beacon.cmd_set || f.cmdId !== beacon.cmd_id) return null;
  const text = Array.from(f.payload, (b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "\0")).join("");
  const id = text.split("\0")[0]?.trim() ?? "";
  return new RegExp(`^${beacon.prefix}`, "i").test(id) ? id : null;
}

/** The air unit whose beacon is in these bytes (a handshake's reply), or null. */
export function airBeacon(raw: Uint8Array): { platform: string; device: string } | null {
  const { frames } = crcFrames(raw);
  for (const { platform, beacon } of beaconPlatforms())
    for (const f of frames) {
      const device = beaconDevice(f, beacon);
      if (device) return { platform, device };
    }
  return null;
}

/** The reply's rc for an injected command: a frame addressed back to the sender with the same
 *  cmd_set/cmd_id; the rc is its last payload byte. The beacon and the arrival ACK (no payload)
 *  are not replies. */
function replyRc(f: DumlFrame, cfg: BlackboxConfig): number | null {
  if (f.receiver !== cfg.sender || f.cmdSet !== cfg.cmd_set || f.cmdId !== cfg.cmd_id) return null;
  return f.payload.length > 0 ? f.payload[f.payload.length - 1] : null;
}

export interface AirPipe {
  transferOut(endpointNumber: number, data: Uint8Array): Promise<unknown>;
  transferIn(endpointNumber: number, length: number): Promise<{ data?: { buffer: ArrayBufferLike; byteOffset: number; byteLength: number } | null } | null>;
}

/** Continuous CRC-checked reader on a claimed DUML pipe: queues frames until the pipe drops (the
 *  gadget teardown of the run step rejects the pending read) or stop() is called. */
function startReader(dev: AirPipe, epIn: number) {
  let tail: Uint8Array = new Uint8Array(0);
  const r = { frames: [] as DumlFrame[], alive: true, stop() { r.alive = false; } };
  void (async () => {
    while (r.alive) {
      try {
        const x = await dev.transferIn(epIn, 1024);
        const d = x?.data;
        if (d?.byteLength) {
          const joined = new Uint8Array(tail.length + d.byteLength);
          joined.set(tail, 0);
          joined.set(new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer), tail.length);
          const { frames, tail: rest } = crcFrames(joined);
          r.frames.push(...frames);
          tail = rest;
        }
      } catch { r.alive = false; }
    }
  })();
  return r;
}

type Reader = ReturnType<typeof startReader>;

/** The first queued frame matching pred, consumed; null when the pipe died or the wait expired. */
async function waitFrame(reader: Reader, pred: (f: DumlFrame) => boolean, timeoutMs: number): Promise<DumlFrame | null> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const i = reader.frames.findIndex(pred);
    if (i >= 0) return reader.frames.splice(i, 1)[0];
    if (!reader.alive || Date.now() >= end) return null;
    await sleep(25);
  }
}

/** One command through the injection handler: the reply's rc byte, or null when none arrived within
 *  reply_ms. An accepted start latches the exporter busy and answers d7 at once; pace through that
 *  until the busy budget expires instead of taking it for a verdict. */
async function inject(dev: AirPipe, epOut: number, reader: Reader, cfg: BlackboxConfig, u: AdbUnlockConfig,
  seq: { n: number }, command: string, waitMs = u.reply_ms): Promise<number | null> {
  const isRc = (f: DumlFrame) => replyRc(f, cfg) !== null;
  const busyEnd = Date.now() + u.busy_ms;
  for (;;) {
    while (await waitFrame(reader, isRc, 0)) { /* drain stale replies before this command */ }
    await dev.transferOut(epOut, blackboxServiceFrame(command, ++seq.n, cfg));
    const end = Date.now() + waitMs;
    let rc: number | null = null;
    for (;;) {
      const f = await waitFrame(reader, isRc, Math.min(400, Math.max(0, end - Date.now())));
      if (f) { rc = replyRc(f, cfg); break; }
      if (!reader.alive || Date.now() >= end) break;
    }
    if (rc === AIR_RC.EXPORTER_BUSY && Date.now() < busyEnd) { await sleep(u.busy_pace_ms); continue; }
    return rc;
  }
}

export interface AirUnlockResult { device: string }

/** Run the air-unit session-ADB unlock on an already-claimed DUML pipe. Returns the identified
 *  device, or throws (with nothing written) when the beacon never comes or a probe says this build
 *  was not verified. */
export async function airUnlock(
  dev: AirPipe, epOut: number, epIn: number, cfg: BlackboxConfig, u: AdbUnlockConfig,
  log: (s: string) => void,
): Promise<AirUnlockResult | null> {
  const reader = startReader(dev, epIn);
  try {
    const bf = await waitFrame(reader, (f) => beaconDevice(f, u.beacon) !== null, u.beacon.wait_ms);
    const device = bf ? beaconDevice(bf, u.beacon) : null;
    if (!device) return null;   // not this platform on this pipe
    log(`identified ${device}; probing the handler…`);
    const seq = { n: cfg.seq };
    for (const probe of u.probes) {
      const rc = await inject(dev, epOut, reader, cfg, u, seq, probe.command);
      log(`  ${probe.label}: ${airRcVerdict(rc)}`);
      // a required probe that times out (null) aborts too: nothing is written on an unproven state
      if (probe.required && rc !== AIR_RC.OK)
        throw new Error(`the recon probe "${probe.label}" failed (${airRcVerdict(rc)}) — wrong build or no handler on this firmware; nothing was written`);
    }
    // Guard: never truncate a file another tool staged at this path. OpenDJI / N3 ROOT also use
    // /data/dji/boot-adb.sh (bootadb.ts moved its own script to tg-adb.sh for exactly this reason),
    // and we do not restore what we overwrite. The inject channel returns only an rc, so a command
    // whose rc answers the question gates the write: absent (`test ! -e`) or already byte-for-byte
    // our own script (`grep -qxF` — `echo '<script>'` below writes just that one line plus a
    // trailing newline, so a whole-line fixed match is exact) → OK; anything else, or a timeout
    // (null), aborts with nothing written.
    const guardRc = await inject(dev, epOut, reader, cfg, u, seq,
      `test ! -e ${u.script_path} || grep -qxF '${u.script}' ${u.script_path}`);
    log(`  guard ${u.script_path}: ${airRcVerdict(guardRc)}`);
    if (guardRc === AIR_RC.SHELL_RAN)
      throw new Error(`${u.script_path} already holds another tool's script; tinkerglass will not replace it — move it aside and retry`);
    if (guardRc !== AIR_RC.OK)
      throw new Error(`could not check ${u.script_path} (${airRcVerdict(guardRc)}); nothing was written`);
    const dir = u.script_path.slice(0, u.script_path.lastIndexOf("/"));
    const writeRc = await inject(dev, epOut, reader, cfg, u, seq, `mkdir -p ${dir};echo '${u.script}' > ${u.script_path}`);
    log(`  write ${u.script_path}: ${airRcVerdict(writeRc)}`);
    if (writeRc !== AIR_RC.OK)
      throw new Error(`could not stage ${u.script_path} (${airRcVerdict(writeRc)}); the device is unchanged`);
    const verifyRc = await inject(dev, epOut, reader, cfg, u, seq, `test -f ${u.script_path}`);
    log(`  verify: ${airRcVerdict(verifyRc)}`);
    if (verifyRc !== AIR_RC.OK)
      throw new Error(`${u.script_path} did not land (${airRcVerdict(verifyRc)}); aborting before the USB switch, the device is unchanged`);
    log("  running it — the USB gadget drops for a few seconds and comes back with ADB…");
    let runRc: number | null = null;
    let threw: unknown = null;
    try {
      runRc = await inject(dev, epOut, reader, cfg, u, seq, `sh ${u.script_path}`, u.run_ms);
    } catch (e) { threw = e; }   // the gadget teardown rejects the transfer — the expected outcome
    if (runRc === AIR_RC.EXPORTER_BUSY)
      throw new Error("the exporter stayed busy — the script was NOT run; wait a few seconds and retry");
    // An rc while the pipe is still up means the switch did not happen, and so does a real error.
    // No reply at all counts as success, as on the hardware-validated procedure: the caller then
    // waits for ADB to come up and reports it if it does not.
    if (runRc !== null && reader.alive)
      throw new Error(`unexpected rc (${airRcVerdict(runRc)}) from the run step — inspect the air unit before retrying`);
    if (threw && reader.alive) throw threw;
    return { device };
  } finally {
    reader.stop();
  }
}
