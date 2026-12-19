/// <reference types="w3c-web-usb" />
// Enable root ADB over USB with DJI's own DUML command (ported from toolya's
// WebUSB client). Works with navigator.usb in the browser and with the `usb`
// package's WebUSB implementation in Node. Sends the firmware's known cmd_id
// only; the 0x60–0x6F scan of unknown commands needs allowScan (Developer mode).
import {
  DEFAULT_PLATFORM, blackboxUnlock, device as contract, firmware, firmwareInfo, platformFromProduct,
  platformFromUsbProductName, platformInfo, type BlackboxUnlock, type FirmwareInfo, type PlatformId,
} from "./contract.ts";
import {
  BLACKBOX_RC, FrameSink, airBeaconFrame, blackboxFrame, blackboxRc, blackboxRcVerdict,
  enablePlan, parseAirBeacon, parseHandshake, type DumlFrame, type DumlPort,
} from "./duml.ts";
import { sleep } from "./device.ts";

export interface EnableResult {
  alreadyEnabled: boolean;
  platform: PlatformId;
  firmware: FirmwareInfo;
  deviceName?: string | null;
  cmdId?: number;
}

export interface EnableOpts {
  log: (s: string) => void;
  /** Pick the device (default: requestDevice with DJI's vendor id). */
  pick?: () => Promise<USBDevice>;
  /** Called after the handshake; return false to stop before enabling. */
  confirmFirmware: (fw: FirmwareInfo) => Promise<boolean>;
  allowScan?: boolean;
}

export class UsbClaimError extends Error {
  readonly reason?: string;
  constructor(reason?: string) {
    super(`could not claim the goggles' DUML USB interface${reason ? ` (${reason})` : ""} — on Windows Interface 4 needs WinUSB (Zadig), on Linux check the udev rule for 2ca3, or close other programs using the goggles`);
    this.name = "UsbClaimError";
    this.reason = reason;
  }
}

type Pipe = { iface: number; epOut: number; epIn: number };

export function adbInterfacePresent(d: USBDevice): boolean {
  for (const intf of d.configuration?.interfaces ?? [])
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

/** Continuous reader on a claimed DUML pipe: queues CRC-verified frames until the pipe drops
 *  (the gadget teardown of the unlock's run step rejects the pending read) or stop() is called. */
function startReader(d: USBDevice, pipe: Pipe) {
  const sink = new FrameSink();
  const r = {
    frames: [] as DumlFrame[],
    alive: true,
    stop() { r.alive = false; },
  };
  void (async () => {
    while (r.alive) {
      try {
        const x = await d.transferIn(pipe.epIn, 1024);
        if (x.data?.byteLength)
          r.frames.push(...sink.feed(new Uint8Array(x.data.buffer.slice(x.data.byteOffset, x.data.byteOffset + x.data.byteLength))));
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

const BLACKBOX_SEQ_BASE = 0x2711;

/** One command through the grep sink: the reply's rc byte, or null when none arrived within
 *  waitMs. After every accepted start the exporter latches busy and answers d7 at once; pace
 *  through that until the busy budget expires instead of treating it as a verdict. */
async function inject(d: USBDevice, pipe: Pipe, reader: Reader, bb: BlackboxUnlock, seq: { n: number },
  command: string, waitMs = 2500): Promise<number | null> {
  const isRc = (f: DumlFrame) => blackboxRc(f, bb) !== null;
  const busyEnd = Date.now() + 10_000;
  for (;;) {
    // a reply arriving after its wait expired must not be misattributed to this command
    while (await waitFrame(reader, isRc, 0)) { /* drain */ }
    await d.transferOut(pipe.epOut, blackboxFrame(command, ++seq.n, bb, bb.clientMax) as BufferSource);
    const end = Date.now() + waitMs;
    let rc: number | null = null;
    for (;;) {
      const f = await waitFrame(reader, isRc, Math.min(400, Math.max(0, end - Date.now())));
      if (f) { rc = blackboxRc(f, bb); break; }
      if (!reader.alive || Date.now() >= end) break;
    }
    if (rc === BLACKBOX_RC.EXPORTER_BUSY && Date.now() < busyEnd) { await sleep(700); continue; }
    return rc;
  }
}

/** Read-only predicate probes: the gate before any write. A missing handler (e0), a filtered
 *  client string (d6) or a shell that is not uid 0 means a build this unlock was not verified
 *  on; abort there, before anything lands on the device. */
const BLACKBOX_RECON: { label: string; snippet: string; required: boolean }[] = [
  { label: "uid 0", snippet: "test $(id -u) -eq 0", required: true },
  { label: "Android build.prop", snippet: "test -f /system/build.prop", required: false },
  { label: "adbd present", snippet: "test -x /system/bin/adbd", required: true },
  { label: "setprop present", snippet: "test -x /system/bin/setprop", required: true },
  { label: "ro.debuggable=1", snippet: 'test "$(getprop ro.debuggable)" = 1', required: false },
  { label: "configfs gadget", snippet: "test -d /sys/kernel/config/usb_gadget", required: false },
];

/** Session ADB on an air unit with adb_method "blackbox" (contract device.json
 *  platforms.za530.adb_blackbox): identify it by its 1 Hz beacon, gate on the recon probes,
 *  stage one inert script in DJI's data dir and run it. The script retoggles sys.usb.config on
 *  the device (the DUML pipe drops mid-sequence, so no reply is the expected outcome) and a
 *  power cycle restores the stock composition. Returns null when no beacon answers on this pipe. */
async function blackboxAdb(d: USBDevice, pipe: Pipe, bb: BlackboxUnlock, log: (s: string) => void): Promise<{ device: string; platform: "za530" } | null> {
  const reader = startReader(d, pipe);
  try {
    const bf = await waitFrame(reader, (f) => airBeaconFrame(f) !== null, 3500);
    const beacon = bf ? airBeaconFrame(bf) : null;
    if (!beacon) return null;
    log(`identified ${platformInfo(beacon.platform).name} (${beacon.device}); probing the blackbox handler…`);
    const seq = { n: BLACKBOX_SEQ_BASE };
    for (const probe of BLACKBOX_RECON) {
      const rc = await inject(d, pipe, reader, bb, seq, probe.snippet);
      log(`  ${probe.label}: ${blackboxRcVerdict(rc)}`);
      if (probe.required && rc !== BLACKBOX_RC.OK)
        throw new Error(`the recon probe "${probe.label}" failed (${blackboxRcVerdict(rc)}) — wrong build or no handler on this firmware; nothing was written`);
    }
    // userdebug: adbd comes up uid 0 the moment it starts — no permissive hack needed here
    const script = `setprop service.adb.root 1;setprop sys.usb.config none;sleep 2;setprop sys.usb.config ${contract.usb.config_adb_air}`;
    const dir = bb.scriptPath.slice(0, bb.scriptPath.lastIndexOf("/"));
    const writeRc = await inject(d, pipe, reader, bb, seq, `mkdir -p ${dir};echo '${script}' > ${bb.scriptPath}`);
    log(`  write ${bb.scriptPath}: ${blackboxRcVerdict(writeRc)}`);
    if (writeRc !== BLACKBOX_RC.OK)
      throw new Error(`could not stage ${bb.scriptPath} (${blackboxRcVerdict(writeRc)}); the device is unchanged`);
    const verifyRc = await inject(d, pipe, reader, bb, seq, `test -f ${bb.scriptPath}`);
    log(`  verify: ${blackboxRcVerdict(verifyRc)}`);
    if (verifyRc !== BLACKBOX_RC.OK)
      throw new Error(`${bb.scriptPath} did not land (${blackboxRcVerdict(verifyRc)}); aborting before the USB switch, the device is unchanged`);
    log("  running it — the USB gadget drops for a few seconds and comes back with ADB…");
    let runRc: number | null = null;
    try {
      runRc = await inject(d, pipe, reader, bb, seq, `sh ${bb.scriptPath}`, 1000);
    } catch { runRc = null; }   // the gadget teardown rejects the transfer — the expected outcome
    if (runRc === BLACKBOX_RC.EXPORTER_BUSY)
      throw new Error("the exporter stayed busy — the script was NOT run; wait a few seconds and retry");
    if (runRc !== null && reader.alive)
      throw new Error(`unexpected rc (${blackboxRcVerdict(runRc)}) from the run step — inspect the air unit before retrying`);
    return beacon;
  } finally {
    reader.stop();
  }
}

/** The blackbox session-ADB unlock over the pipes DUML answers on; closes the device when done. */
async function runBlackbox(d: USBDevice, ports: DumlPort[], bb: BlackboxUnlock, log: (s: string) => void): Promise<{ device: string; platform: "za530" }> {
  let air: { device: string; platform: "za530" } | null = null;
  let claimed = 0;
  let claimErr: string | undefined;
  try {
    for (const pipe of resolvePipes(d, ports)) {
      try { await d.claimInterface(pipe.iface); } catch (e) {
        claimErr ??= e instanceof Error ? e.message : String(e);
        continue;
      }
      claimed++;
      try {
        air = await blackboxAdb(d, pipe, bb, log);
      } finally {
        try { await d.releaseInterface(pipe.iface); } catch { /* ignore */ }
      }
      if (air) break;
    }
    if (claimed === 0) throw new UsbClaimError(claimErr);
    if (!air) throw new Error("the O4 Air Unit did not emit its ZA530 DUML beacon on interface 4");
    log("ADB enabled; the air unit reconnects in a few seconds");
    return air;
  } finally {
    try { await d.close(); } catch { /* re-enumerating */ }
  }
}

export async function enableAdb(usb: USB, opts: EnableOpts): Promise<EnableResult> {
  const { log } = opts;
  const d = opts.pick ? await opts.pick() : await usb.requestDevice({ filters: [{ vendorId: contract.usb.vid }] });
  const hintedPlatform = platformFromUsbProductName(d.productName) ?? DEFAULT_PLATFORM;
  log(`opening ${d.productName || platformInfo(hintedPlatform).name}…`);
  await d.open();
  if (d.configuration === null) await d.selectConfiguration(1);
  if (adbInterfacePresent(d)) {
    try { await d.close(); } catch { /* ignore */ }
    log("ADB is already enabled");
    return { alreadyEnabled: true, platform: hintedPlatform, firmware: firmwareInfo(null, hintedPlatform), deviceName: d.productName };
  }

  const probe = enablePlan(firmware.adb_cmd_id, []);
  const bb = blackboxUnlock(hintedPlatform);
  if (bb) {
    const air = await runBlackbox(d, probe.ports, bb, log);
    return { alreadyEnabled: false, platform: air.platform, firmware: firmwareInfo(null, air.platform), deviceName: air.device };
  }

  let live: Pipe | undefined;
  let fwVersion: string | undefined;
  let detectedPlatform: PlatformId = hintedPlatform;
  let claimed = 0;
  let claimErr: string | undefined;
  for (const pipe of resolvePipes(d, probe.ports)) {
    try { await d.claimInterface(pipe.iface); } catch (e) {
      claimErr ??= e instanceof Error ? e.message : String(e);
      continue;
    }
    claimed++;
    log("handshake…");
    const raw = await handshake(d, pipe, probe.handshake, probe.initCount);
    const air = parseAirBeacon(raw);
    if (air) {
      // an air unit on a product name that gave no platform hint: it has no engpc
      // handshake; its session ADB goes through the blackbox command instead
      try { await d.releaseInterface(pipe.iface); } catch { /* ignore */ }
      const bbAir = blackboxUnlock(air.platform);
      if (!bbAir) throw new Error(`${air.device}: the contract has no blackbox unlock for ${air.platform}`);
      log(`identified ${platformInfo(air.platform).name} (${air.device})`);
      await runBlackbox(d, probe.ports, bbAir, log);
      return { alreadyEnabled: false, platform: air.platform, firmware: firmwareInfo(null, air.platform), deviceName: air.device };
    }
    const hs = parseHandshake(raw);
    fwVersion ??= hs.firmware;
    const hsPlat = platformFromProduct(hs.device);
    if (hsPlat) detectedPlatform = hsPlat;
    if (hs.ok) { live = pipe; break; }
    try { await d.releaseInterface(pipe.iface); } catch { /* ignore */ }
  }
  if (!live) {
    try { await d.close(); } catch { /* ignore */ }
    if (claimed === 0) throw new UsbClaimError(claimErr);
    throw new Error("the device did not answer on any DUML interface — check the cable and that it is switched on");
  }
  const fw = firmwareInfo(fwVersion ?? null, detectedPlatform);
  log(`firmware ${fw.version ?? "unknown"} (${fw.status})`);
  if (!(await opts.confirmFirmware(fw))) {
    try { await d.close(); } catch { /* ignore */ }
    throw new Error("stopped before enabling ADB");
  }

  const plan = enablePlan(fw.adbCmdId, opts.allowScan ? firmware.scan_cmd_ids : []);
  log(`enabling ADB (cmd_id 0x${fw.adbCmdId.toString(16)})…`);
  let cmdId = await sendUntilGone(usb, d, live, [plan.enable], 5000);
  if (cmdId === null && opts.allowScan && plan.candidates.length) {
    log("no switch; scanning other cmd_ids (Developer mode)…");
    cmdId = await sendUntilGone(usb, d, live, plan.candidates, 0);
  }
  try { await d.close(); } catch { /* re-enumerating */ }
  if (cmdId === null) throw new Error("the goggles did not switch to ADB");
  log(`ADB enabled (cmd_id 0x${cmdId.toString(16)}); the goggles reconnect in about 5 s`);
  return { alreadyEnabled: false, platform: detectedPlatform, firmware: fw, deviceName: d.productName, cmdId };
}
