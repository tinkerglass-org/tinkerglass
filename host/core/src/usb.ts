/// <reference types="w3c-web-usb" />
// Enable root ADB over USB with DJI's own DUML command (ported from toolya's
// WebUSB client). Works with navigator.usb in the browser and with the `usb`
// package's WebUSB implementation in Node. Sends the firmware's known cmd_id
// only; the 0x60–0x6F scan of unknown commands needs allowScan (Developer mode).
import {
  detectPlatform, device as contract, firmwareInfo, g2FirmwareInfo, g2Root, targetPlatform,
  type FirmwareInfo, type BlackboxConfig,
} from "./contract.ts";
import { CMD_TYPE_REPLY, DUML_PORTS, enablePlan, parseHandshake, takeFrames, type DumlFrame, type DumlPort } from "./duml.ts";
import { makeUsbBlackboxLink, makeBlackboxServiceRunner, blackboxStatusExchange, type BlackboxLink } from "./blackbox.ts";
import { provisionBootAdb } from "./bootadb.ts";
import { sleep } from "./device.ts";
import {
  g2GetSsidPacket, g2RestorableName, g2RootSteps, g2VersionPacket, isG2Ignored, isG2Reply,
  looksLikeG2Identity, parseG2Ssid, parseG2Version,
} from "./g2.ts";

export interface EnableResult {
  alreadyEnabled: boolean;
  firmware: FirmwareInfo;
  deviceName?: string | null;
  cmdId?: number;
  /** Goggles 2: /data/enable_uvc was created; power-cycle the goggles to enter root ADB */
  needsPowerCycle?: boolean;
  /** platform id when the stock-mode flow identified the goggles (e.g. "zv900") */
  platform?: string;
}

/** A device whose handshake id names no known platform, and the platform whose command it would get. */
export interface UnknownDevice {
  raw: string | undefined;
  assumedPlatform: string;
}

export interface EnableOpts {
  log: (s: string) => void;
  /** Pick the device (default: requestDevice with DJI's vendor id). */
  pick?: () => Promise<USBDevice>;
  /** Called before anything is sent to goggles that still need ADB enabled; return false to stop. */
  confirmEnable?: () => Promise<boolean>;
  /** Called after the handshake; return false to stop before enabling. */
  confirmFirmware: (fw: FirmwareInfo) => Promise<boolean>;
  /** Asked before confirmFirmware when the handshake id names no known platform; without it such a
   *  device is refused. `device` is the one asked about, so an unplug can answer for it. */
  confirmUnknownDevice?: (id: UnknownDevice, device: USBDevice) => Promise<boolean>;
  allowScan?: boolean;
  /** how long the N3 gets to leave USB after its command gave no reply (tests) */
  switchMs?: number;
  /** pause between Goggles 2 SSID writes (default: real sleep; host tests pass a no-op) */
  pause?: (ms: number) => Promise<void>;
}

export class UsbClaimError extends Error {
  readonly reason?: string;
  constructor(reason?: string) {
    super(`could not claim the goggles' DUML USB interface${reason ? ` (${reason})` : ""} — on Windows Interface 4 needs WinUSB (Zadig), on Linux check the udev rule for 2ca3, or close other programs using the goggles (DJI Assistant 2 on a PC, DJI Fly on an Android phone)`);
    this.name = "UsbClaimError";
    this.reason = reason;
  }
}

/** The browser's device list was closed without a choice: cancelled, or the goggles were not in it. */
export class NoDeviceChosenError extends Error {
  constructor() {
    super("no device chosen");
    this.name = "NoDeviceChosenError";
  }
}

async function requestDevice(usb: USB): Promise<USBDevice> {
  try { return await usb.requestDevice({ filters: [{ vendorId: contract.usb.vid }] }); } catch (e) {
    // only here: other WebUSB calls also reject with NotFoundError, e.g. when the device is unplugged
    if ((e as Error | undefined)?.name === "NotFoundError") throw new NoDeviceChosenError();
    throw e;
  }
}

const reportedId = (raw: string | undefined) => raw ? `id ${JSON.stringify(raw)}` : "no id";

export class UnknownDeviceError extends Error {
  readonly id: UnknownDevice;
  constructor(id: UnknownDevice) {
    super(`stopped before enabling ADB: the device is not recognized as supported goggles (it reports ${reportedId(id.raw)})`);
    this.name = "UnknownDeviceError";
    this.id = id;
  }
}

type Pipe = { iface: number; epOut: number; epIn: number };

export function adbInterfacePresent(d: USBDevice): boolean {
  // a device that is not open yet has no active configuration, only the list
  for (const intf of d.configuration?.interfaces ?? d.configurations?.flatMap((c) => c.interfaces) ?? [])
    for (const alt of intf.alternates)
      if (alt.interfaceClass === 0xff && alt.interfaceSubclass === 0x42 && alt.interfaceProtocol === 0x01) return true;
  return false;
}

/** The DUML pipes to try. A port's interface number comes first, with the endpoints that interface
 * actually has: the endpoint numbers depend on the USB mode (stock and tinkerglass mode:
 * 0x04/0x85 on interface 4; DJI's ADB mode and older tinkerglass layouts differ). Then the
 * port's endpoint numbers wherever they are. */
export function resolvePipes(d: USBDevice, ports: DumlPort[]): Pipe[] {
  const pipes: Pipe[] = [];
  const add = (p: Pipe) => { if (!pipes.some((q) => q.iface === p.iface)) pipes.push(p); };
  const bulk = (alt: USBAlternateInterface, dir: USBDirection) => alt.endpoints.find((e) => e.direction === dir && e.type === "bulk")?.endpointNumber;
  for (const p of ports) {
    const intf = d.configuration?.interfaces.find((i) => i.interfaceNumber === p.iface);
    const alt = intf?.alternates[0];
    const o = alt && bulk(alt, "out"), i = alt && bulk(alt, "in");
    if (alt?.interfaceClass === 0xff && o !== undefined && i !== undefined) { add({ iface: p.iface, epOut: o, epIn: i }); continue; }
    let found: Pipe | undefined;
    outer: for (const x of d.configuration?.interfaces ?? [])
      for (const a of x.alternates) {
        const outs = a.endpoints.filter((e) => e.direction === "out").map((e) => e.endpointNumber);
        const ins = a.endpoints.filter((e) => e.direction === "in").map((e) => e.endpointNumber);
        if (outs.includes(p.epOut) && ins.includes(p.epIn)) { found = { iface: x.interfaceNumber, epOut: p.epOut, epIn: p.epIn }; break outer; }
      }
    add(found ?? { iface: p.iface, epOut: p.epOut, epIn: p.epIn });
  }
  return pipes;
}

async function handshake(d: USBDevice, pipe: Pipe, packets: Uint8Array[], initCount: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let done = false;
  let reading = true;
  const seen = () => new TextDecoder("latin1").decode(concat(chunks)).includes("</dji>");
  const reader = (async () => {
    while (reading) {
      try {
        const r = await d.transferIn(pipe.epIn, 1024);
        if (r.data?.byteLength) {
          chunks.push(new Uint8Array(r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength)));
          if (seen()) { done = true; reading = false; }
        }
      } catch { break; }
    }
  })();
  for (let i = 0; i < packets.length && !done; i++) {
    try { await d.transferOut(pipe.epOut, packets[i] as BufferSource); } catch { break; }
    await sleep(i < initCount ? 50 : 60);
  }
  for (let i = 0; i < 20 && !done; i++) await sleep(50);
  reading = false;
  void reader;
  return concat(chunks);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

class FrameReader {
  private buffer: Uint8Array = new Uint8Array(0);
  private queue: DumlFrame[] = [];
  private waiters: { match: (f: DumlFrame) => boolean; resolve: (f: DumlFrame | null) => void; timer: ReturnType<typeof setTimeout> }[] = [];
  private stopped = false;
  private readonly d: USBDevice;
  private readonly pipe: Pipe;

  constructor(d: USBDevice, pipe: Pipe) {
    this.d = d;
    this.pipe = pipe;
    void this.loop();
  }

  private async loop() {
    while (!this.stopped) {
      let r: USBInTransferResult;
      try { r = await this.d.transferIn(this.pipe.epIn, 4096); } catch { break; }
      if (!r.data?.byteLength) continue;
      const chunk = new Uint8Array(r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength));
      const { frames, rest } = takeFrames(concat([this.buffer, chunk]));
      this.buffer = rest;
      for (const f of frames) this.dispatch(f);
    }
    this.stop();
  }

  private dispatch(f: DumlFrame) {
    if (isG2Ignored(f)) return;
    for (let i = 0; i < this.waiters.length; i++) {
      const w = this.waiters[i];
      if (!w.match(f)) continue;
      clearTimeout(w.timer);
      this.waiters.splice(i, 1);
      w.resolve(f);
      return;
    }
    this.queue.push(f);
    if (this.queue.length > 64) this.queue.shift();
  }

  waitFor(match: (f: DumlFrame) => boolean, timeoutMs: number): Promise<DumlFrame | null> {
    const i = this.queue.findIndex(match);
    if (i >= 0) return Promise.resolve(this.queue.splice(i, 1)[0]);
    if (this.stopped) return Promise.resolve(null);
    return new Promise((resolve) => {
      const w = { match, resolve, timer: undefined as unknown as ReturnType<typeof setTimeout> };
      w.timer = setTimeout(() => {
        const k = this.waiters.indexOf(w);
        if (k >= 0) this.waiters.splice(k, 1);
        resolve(null);
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  timedOut = false;

  send(packet: Uint8Array, timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.timedOut = true;
        reject(new Error("USB write timed out"));
      }, timeoutMs);
    });
    return Promise.race([this.d.transferOut(this.pipe.epOut, packet as BufferSource), timeout])
      .finally(() => clearTimeout(timer));
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const w of this.waiters.splice(0)) { clearTimeout(w.timer); w.resolve(null); }
  }
}

export interface G2EnableOutcome {
  matched: boolean;
  result?: EnableResult;
}

/** Stock-mode Goggles 2 probe and root-ADB procedure on a claimed DUML pipe. Returns
 *  `matched: false` when the device does not answer as zv900 (e.g. G3 never reaches here). */
export async function enableG2InStock(d: USBDevice, pipe: Pipe, opts: Pick<EnableOpts, "log" | "confirmFirmware" | "pause">): Promise<G2EnableOutcome> {
  const pause = opts.pause ?? sleep;
  const reader = new FrameReader(d, pipe);
  const ask = async (packet: Uint8Array, target: number, cmdSet: number, cmdId: number, seq: number, timeoutMs: number) => {
    await reader.send(packet, Math.max(g2Root.window_ms, timeoutMs));
    return reader.waitFor((f) => isG2Reply(f, cmdSet, cmdId, seq, target), timeoutMs);
  };
  try {
    const [vSet, vId] = g2Root.duml.version_cmd;
    const versionSeq = 0x6101;
    const vReply = await ask(g2VersionPacket(versionSeq), g2Root.duml.version_target, vSet, vId, versionSeq, g2Root.probe_ms);
    if (!vReply) return { matched: false };
    const version = parseG2Version(vReply.payload);
    if (!version) return { matched: false };
    const fw = g2FirmwareInfo(version.build);
    const entry = g2Root.builds[String(version.build)];
    opts.log(`${g2Root.name} detected (${version.name}), build field ${version.build}`);
    if (version.build !== g2Root.duml.root_build || entry?.root !== true) {
      const label = entry ? `${entry.version} (${entry.build})` : `build field ${version.build}`;
      throw new Error(`${g2Root.name} firmware ${label} cannot be rooted by the V01.05 SSID procedure; it needs V01.05 (build field ${g2Root.duml.root_build}). Nothing was written.`);
    }

    const [gSet, gId] = g2Root.duml.get_ssid;
    const ssidSeq = 0x6102;
    const rGet = await ask(g2GetSsidPacket(ssidSeq), g2Root.duml.wireless_target, gSet, gId, ssidSeq, g2Root.window_ms);
    if (!rGet) throw new Error("the goggles did not answer the network name query; nothing was written");
    const original = parseG2Ssid(rGet.payload);
    if (!original) throw new Error("the goggles' network name could not be read; nothing was written");
    if (!g2RestorableName(original))
      throw new Error("the current network name contains a quote or a line break and cannot be restored safely; nothing was written");
    opts.log(`current network name read (${original.length} bytes)`);

    if (!(await opts.confirmFirmware(fw))) throw new Error("stopped before enabling ADB");

    const steps = g2RootSteps(original);
    const writes = steps.filter((s) => s.label === "inject" || s.label === "flush");
    const restore = steps.find((s) => s.label === "restore")!;
    const confirm = steps.find((s) => s.label === "confirm")!;
    let wrote = false;
    let failure: Error | null = null;
    try {
      for (const step of writes) {
        opts.log(`${step.label === "inject" ? "preparing" : "flushing"} the root-ADB marker through the network name…`);
        wrote = true;
        const reply = await ask(step.packet, step.target, step.cmdSet, step.cmdId, step.seq, g2Root.window_ms);
        if (!reply) throw new Error(`the wireless module did not acknowledge the ${step.label} write`);
        if (step.pauseMs) await pause(step.pauseMs);
      }
    } catch (e) {
      failure = e instanceof Error ? e : new Error(String(e));
    }
    if (wrote && reader.timedOut) {
      const stuck = new Error("the USB write timed out; the network name could not be restored safely — check it on the goggles");
      if (failure) throw new Error(`${failure.message}; ${stuck.message}`);
      throw stuck;
    }
    if (wrote) {
      try {
        opts.log("restoring the original network name…");
        const rRestore = await ask(restore.packet, restore.target, restore.cmdSet, restore.cmdId, restore.seq, g2Root.window_ms);
        if (!rRestore) throw new Error("the wireless module did not acknowledge restoring the network name");
        if (restore.pauseMs) await pause(restore.pauseMs);
        const rConfirm = await ask(confirm.packet, confirm.target, confirm.cmdSet, confirm.cmdId, confirm.seq, g2Root.window_ms);
        const now = rConfirm ? parseG2Ssid(rConfirm.payload) : null;
        if (!now || !sameBytes(now, original))
          throw new Error("the original network name could not be confirmed after restoring it; set it back on the goggles");
        opts.log("network name restored and confirmed");
      } catch (e) {
        const restoreFailure = e instanceof Error ? e : new Error(String(e));
        if (failure) throw new Error(`${failure.message}; restore also failed: ${restoreFailure.message}`);
        throw restoreFailure;
      }
    }
    if (failure) throw failure;
    return { matched: true, result: {
      alreadyEnabled: false, firmware: fw, deviceName: d.productName, needsPowerCycle: true, platform: g2Root.platform,
    } };
  } finally {
    reader.stop();
  }
}

/** Send packets until the device disconnects (= switched to ADB). */
async function sendUntilGone(usb: USB, d: USBDevice, pipe: Pipe, pkts: Uint8Array[], waitMs: number): Promise<number | null> {
  let gone = false;
  const onDisc = (e: USBConnectionEvent) => { if (e.device === d) gone = true; };
  usb.addEventListener("disconnect", onDisc);
  try {
    await sleep(200);
    for (const pkt of pkts) {
      try { await d.transferOut(pipe.epOut, pkt as BufferSource); } catch { return pkt[10]; }
      const end = Date.now() + (pkts.length === 1 ? waitMs : 200);
      while (!gone && Date.now() < end) await sleep(100);
      if (gone) return pkt[10];
    }
    return null;
  } finally {
    usb.removeEventListener("disconnect", onDisc);
  }
}

/** Run the N3's allowed ADB command over dji_blackbox; returns its cmd_id once it ran. */
async function enableOverBlackbox(usb: USB, d: USBDevice, pipe: Pipe, cfg: BlackboxConfig, log: (s: string) => void, switchMs = 15000): Promise<number> {
  const link = makeUsbBlackboxLink(d as unknown as Parameters<typeof makeUsbBlackboxLink>[0], pipe.epOut, pipe.epIn);
  const opts = { timeoutMs: 8000, retries: 8, busyDelayMs: 400 };
  // a fresh unit has no tg-adb.sh: the allowed command would run nothing
  await provisionBootAdb(makeBlackboxServiceRunner(cfg, link, opts), (cmd) => blackboxStatusExchange(cfg, link, cmd, opts), log);

  log(`enabling ADB (dji_blackbox 0x${cfg.cmd_set.toString(16)}/0x${cfg.cmd_id.toString(16)})…`);
  const before = await usb.getDevices().catch((): USBDevice[] => []), listed = before.includes(d);
  const had = new Set(before.filter(adbInterfacePresent));   // other goggles already in ADB mode
  let gone = false;
  const onDisc = (e: USBConnectionEvent) => { if (e.device === d) gone = true; };
  usb.addEventListener("disconnect", onDisc);
  try {
    // One shot, no resend: each execution re-runs the USB switch, and two overlapping runs
    // can leave the gadget half-reconfigured.
    let st: number | null;
    try {
      st = await blackboxStatusExchange(cfg, link, cfg.adb_command, { timeoutMs: 12000, retries: 0 });
    } catch (e) {
      throw new Error(`could not send the N3 ADB command over USB: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (st === null || st === 0x00 || st === 0xe8) {
      // The switch usually cuts the reply off, and a status only says that the script ended. The
      // event can trail the failed read, and goggles that just started switch seconds later
      // (fw 0900: not within 2 s), so look for ADB too.
      const switched = async () => {
        const now = await usb.getDevices().catch(() => null);
        // the `usb` package sends no event for a device that a list already missed
        return gone || (now !== null && ((listed && !now.includes(d)) || now.some((x) => x !== d && !had.has(x) && x.vendorId === contract.usb.vid && adbInterfacePresent(x))));
      };
      for (const end = Date.now() + switchMs; !gone && Date.now() < end;) { if (await switched()) gone = true; else await sleep(100); }
      if (!gone) throw new Error(st === null
        ? "the goggles did not switch to ADB: no reply from the command and no USB disconnect; try again"
        : `the goggles ran the ADB script (status 0x${st.toString(16)}) but stayed in their normal USB mode; turn them off and on, then connect again`);
      log("the goggles left USB to switch to ADB");
    } else if (st === 0xd7) {
      throw new Error("the dji_blackbox exporter was busy; wait a few seconds and try again");
    } else {
      throw new Error(`the goggles did not run the ADB command (status 0x${st.toString(16)}${st === 0xe0 ? ", no handler" : ""})`);
    }
    return cfg.cmd_id;
  } finally {
    usb.removeEventListener("disconnect", onDisc);
  }
}

export async function enableAdb(usb: USB, opts: EnableOpts): Promise<EnableResult> {
  const { log } = opts;
  const d = opts.pick ? await opts.pick() : await requestDevice(usb);
  log(`opening ${d.productName || "goggles"}…`);
  await d.open();
  if (d.configuration === null) await d.selectConfiguration(1);
  if (adbInterfacePresent(d)) {
    try { await d.close(); } catch { /* ignore */ }
    log("ADB is already enabled");
    return { alreadyEnabled: true, firmware: firmwareInfo(null), deviceName: d.productName };
  }

  if (opts.confirmEnable && !(await opts.confirmEnable())) {
    try { await d.close(); } catch { /* ignore */ }
    throw new Error("stopped before enabling ADB");
  }

  const probe = enablePlan(0, []);
  let live: Pipe | undefined;
  let fwVersion: string | undefined;
  let hsDevice: string | undefined;
  let claimed = 0;
  let claimErr: string | undefined;
  for (const pipe of resolvePipes(d, probe.ports)) {
    try { await d.claimInterface(pipe.iface); } catch (e) {
      claimErr ??= e instanceof Error ? e.message : String(e);
      continue;
    }
    claimed++;
    log("handshake…");
    const hs = parseHandshake(await handshake(d, pipe, probe.handshake, probe.initCount));
    fwVersion ??= hs.firmware;
    hsDevice ??= hs.device;
    if (hs.ok && looksLikeG2Identity(hs.device, hs.firmware)) {
      // Goggles 2 answers the 00/4F identity too; never send it the Goggles 3 ADB command.
      log("this is a Goggles 2 identity; switching to its stock-mode flow…");
      try { await d.releaseInterface(pipe.iface); } catch { /* ignore */ }
      continue;
    }
    if (hs.ok) { live = pipe; break; }
    try { await d.releaseInterface(pipe.iface); } catch { /* ignore */ }
  }
  if (!live) {
    if (claimed === 0) {
      try { await d.close(); } catch { /* ignore */ }
      throw new UsbClaimError(claimErr);
    }
    log("not a Goggles 3 handshake; probing Goggles 2 in stock mode…");
    // Release and reopen the device so a pending handshake read cannot consume the G2 reply.
    try { await d.close(); } catch { /* ignore */ }
    await d.open();
    if (d.configuration === null) await d.selectConfiguration(1);
    for (const pipe of resolvePipes(d, probe.ports)) {
      try { await d.claimInterface(pipe.iface); } catch (e) {
        claimErr ??= e instanceof Error ? e.message : String(e);
        continue;
      }
      try {
        const g2 = await enableG2InStock(d, pipe, opts);
        if (g2.matched) {
          try { await d.close(); } catch { /* ignore */ }
          log("root ADB is prepared; power-cycle the goggles, then connect again");
          return g2.result!;
        }
      } catch (e) {
        try { await d.close(); } catch { /* ignore */ }
        throw e;
      } finally {
        try { await d.releaseInterface(pipe.iface); } catch { /* already closed */ }
      }
    }
    try { await d.close(); } catch { /* ignore */ }
    if (claimed === 0) throw new UsbClaimError(claimErr);
    throw new Error("the chosen device did not answer as goggles do (no DUML handshake) — check that you chose the goggles and not another DJI device, the cable, and that they are switched on");
  }
  const detected = detectPlatform(hsDevice);
  const platform = detected ?? targetPlatform();
  if (detected === null) {
    // the picker filters by DJI's USB vendor id only, so this can be another DJI product
    const id: UnknownDevice = { raw: hsDevice, assumedPlatform: platform };
    log(`unrecognized device (${reportedId(hsDevice)}); assuming ${platform} if you go on`);
    let go = false;
    try { go = !!(await opts.confirmUnknownDevice?.(id, d)); }
    finally { if (!go) { try { await d.close(); } catch { /* ignore */ } } }
    if (!go) throw new UnknownDeviceError(id);
  }
  const fw = firmwareInfo(fwVersion ?? null, platform);
  log(`firmware ${fw.version ?? "unknown"} on ${fw.platform} (${fw.status})`);
  if (!(await opts.confirmFirmware(fw))) {
    try { await d.close(); } catch { /* ignore */ }
    throw new Error("stopped before enabling ADB");
  }

  // goggles without a WMS cmd_id get ADB over dji_blackbox, where the contract has it (Goggles N3)
  let cmdId: number | null;
  if (fw.blackbox) {
    try {
      cmdId = await enableOverBlackbox(usb, d, live, fw.blackbox, log, opts.switchMs);
    } catch (e) {
      try { await d.close(); } catch { /* ignore */ }
      throw e;
    }
  } else {
    if (fw.adbCmdId === null) {
      try { await d.close(); } catch { /* ignore */ }
      throw new Error(`enabling ADB over DUML is not supported on ${fw.platform}`);
    }
    const plan = enablePlan(fw.adbCmdId, opts.allowScan ? fw.scanCmdIds : []);
    log(`enabling ADB (cmd_id 0x${fw.adbCmdId.toString(16)})…`);
    cmdId = await sendUntilGone(usb, d, live, [plan.enable], 5000);
    if (cmdId === null && opts.allowScan && plan.candidates.length) {
      log("no switch; scanning other cmd_ids (Developer mode)…");
      cmdId = await sendUntilGone(usb, d, live, plan.candidates, 0);
    }
  }
  try { await d.close(); } catch { /* re-enumerating */ }
  if (cmdId === null) throw new Error("the goggles did not switch to ADB");
  log(`ADB enabled (cmd_id 0x${cmdId.toString(16)}); the goggles reconnect in about 5 s`);
  return { alreadyEnabled: false, firmware: fw, deviceName: d.productName, cmdId };
}

export interface DumlLinkHandle {
  link: BlackboxLink;
  /** release the DUML interface; close the device only when this handle opened it */
  close(): Promise<void>;
}

/** Claim a DUML interface on an already opened/configured USBDevice and return a blackbox-service link.
 *  The device stays open (the caller owns it, e.g. WebUSB while ADB is also connected). */
export async function blackboxLinkOn(d: USBDevice, log: (s: string) => void = () => {}): Promise<DumlLinkHandle> {
  let claimErr: string | undefined;
  for (const pipe of resolvePipes(d, DUML_PORTS)) {
    try { await d.claimInterface(pipe.iface); } catch (e) {
      claimErr ??= e instanceof Error ? e.message : String(e);
      continue;
    }
    log(`DUML service interface ${pipe.iface} (${pipe.epOut.toString(16)}/${pipe.epIn.toString(16)})`);
    return {
      link: makeUsbBlackboxLink(d as unknown as Parameters<typeof makeUsbBlackboxLink>[0], pipe.epOut, pipe.epIn),
      close: async () => { try { await d.releaseInterface(pipe.iface); } catch { /* ignore */ } },
    };
  }
  throw new UsbClaimError(claimErr);
}

/** Open the goggles' USB device (WebUSB: navigator.usb or the Node `usb` package), configure it,
 *  claim a DUML interface and return a blackbox-service link; close() releases and closes. */
export async function openBlackboxLink(usb: USB, opts: { pick?: () => Promise<USBDevice>; log?: (s: string) => void } = {}): Promise<DumlLinkHandle> {
  const d = opts.pick ? await opts.pick() : await requestDevice(usb);
  await d.open();
  if (d.configuration === null) await d.selectConfiguration(1);
  try {
    const h = await blackboxLinkOn(d, opts.log);
    return { link: h.link, close: async () => { await h.close(); try { await d.close(); } catch { /* ignore */ } } };
  } catch (e) {
    try { await d.close(); } catch { /* ignore */ }
    throw e;
  }
}
