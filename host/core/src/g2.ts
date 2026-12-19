// Goggles 2 (zv900) root-ADB procedure in stock USB mode: pure DUML packets and parsing.
// The G3 ADB command does not work on zv900; V01.05 passes the Wi-Fi SSID unescaped into a shell
// command in the wireless module, so two network names create /data/enable_uvc and a power-cycle
// starts the root ADB composition (2ca3:0021). Protocol from OpenG2/GxVRX.
import { g2Root } from "./contract.ts";
import { CMD_TYPE_ACK, CMD_TYPE_REPLY, makePkt, type DumlFrame } from "./duml.ts";

const ascii = (b: Uint8Array) => Array.from(b, (x) => String.fromCharCode(x)).join("");
const bytes = (s: string) => new TextEncoder().encode(s);

export interface G2Version {
  build: number;
  name: string;
}

/** The version request sent to the Goggles 2 stock-mode module 28/5. */
export function g2VersionPacket(seq = 0x6101): Uint8Array {
  const [cmdSet, cmdId] = g2Root.duml.version_cmd;
  return makePkt(g2Root.duml.version_target, cmdSet, cmdId, [], CMD_TYPE_ACK, seq);
}

/** Parse a 00/01 reply payload; null unless it names zv900 and carries the build field. */
export function parseG2Version(payload: Uint8Array): G2Version | null {
  if (payload.length <= g2Root.duml.minor_offset || payload[0] !== 0) return null;
  const nameLen = payload[1] ?? 0;
  const name = ascii(payload.slice(2, 2 + nameLen)).split("\0")[0];
  if (!/^zv900\b/i.test(name)) return null;
  return { build: payload[g2Root.duml.minor_offset], name };
}

/** Read the Wi-Fi SSID from the wireless module. */
export function g2GetSsidPacket(seq = 0x6102): Uint8Array {
  const [cmdSet, cmdId] = g2Root.duml.get_ssid;
  return makePkt(g2Root.duml.wireless_target, cmdSet, cmdId, [], CMD_TYPE_ACK, seq);
}

export function g2RestorableName(name: Uint8Array): boolean {
  return name.length > 0 && name.length <= g2Root.duml.max_name
    && !name.some((c) => c === 0x27 || c === 0x0a || c === 0x0d);
}

export function parseG2Ssid(payload: Uint8Array): Uint8Array | null {
  if (payload.length < 2 || payload[0] !== 0) return null;
  const n = payload[1];
  if (n < 1 || n > g2Root.duml.max_name || payload.length < 2 + n) return null;
  return payload.slice(2, 2 + n);
}

/** Write a network name: length byte followed by the name (07/08). */
export function g2SetSsidPacket(seq: number, name: Uint8Array): Uint8Array {
  if (name.length < 1 || name.length > g2Root.duml.max_name)
    throw new Error(`network name must be 1 to ${g2Root.duml.max_name} bytes`);
  const [cmdSet, cmdId] = g2Root.duml.set_ssid;
  return makePkt(g2Root.duml.wireless_target, cmdSet, cmdId, [name.length, ...name], CMD_TYPE_ACK, seq);
}

export interface G2RootStep {
  label: string;
  packet: Uint8Array;
  pauseMs: number;
  target: number;
  cmdSet: number;
  cmdId: number;
  seq: number;
}

/** The write/flush/restore/read-back sequence after the original name was read. */
export function g2RootSteps(originalName: Uint8Array): G2RootStep[] {
  if (!g2RestorableName(originalName)) throw new Error("the network name cannot be restored safely");
  const [set, setCmd, setId] = [g2Root.duml.wireless_target, g2Root.duml.set_ssid[0], g2Root.duml.set_ssid[1]];
  const [getCmd, getId] = g2Root.duml.get_ssid;
  const steps: G2RootStep[] = g2Root.steps.map((step, i) => ({
    label: i === 0 ? "inject" : i === 1 ? "flush" : `step ${i + 1}`,
    packet: g2SetSsidPacket(0x6103 + i, bytes(step.name)),
    pauseMs: step.pause_ms, target: set, cmdSet: setCmd, cmdId: setId, seq: 0x6103 + i,
  }));
  const restoreSeq = 0x6103 + steps.length;
  steps.push(
    { label: "restore", packet: g2SetSsidPacket(restoreSeq, originalName), pauseMs: g2Root.restore_pause_ms,
      target: set, cmdSet: setCmd, cmdId: setId, seq: restoreSeq },
    { label: "confirm", packet: g2GetSsidPacket(restoreSeq + 1), pauseMs: 0,
      target: set, cmdSet: getCmd, cmdId: getId, seq: restoreSeq + 1 },
  );
  return steps;
}

/** A reply to our request: same route in reverse, addressed to us, with the request's sequence. */
export function isG2Reply(frame: DumlFrame, cmdSet: number, cmdId: number, seq: number, target: number): boolean {
  return frame.sender === target && frame.receiver === g2Root.duml.sender
    && frame.cmdSet === cmdSet && frame.cmdId === cmdId && frame.seq === seq
    && frame.cmdType === CMD_TYPE_REPLY;
}

export function isG2Ignored(frame: DumlFrame): boolean {
  return g2Root.duml.ignore.some(([set, id]) => frame.cmdSet === set && frame.cmdId === id);
}

/** A G3-style identity XML answer that actually belongs to Goggles 2 (00/4F is served there too):
 *  never send the Goggles 3 ADB command after it. */
export function looksLikeG2Identity(device: string | undefined, firmware: string | undefined): boolean {
  const d = (device ?? "").toLowerCase();
  if (d.includes("zv900") || d.includes("pigeon")) return true;
  return /^01\.\d{2}\.0000$/.test((firmware ?? "").trim());
}
