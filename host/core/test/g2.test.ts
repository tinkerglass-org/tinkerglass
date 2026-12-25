// Goggles 2 stock-mode DUML root-ADB flow: pure packets, frame splitting and contract lookups.
import assert from "node:assert/strict";
import { test } from "node:test";
import { g2FirmwareInfo, g2FirmwareInfoFromBuild, g2Root } from "../src/contract.ts";
import { CMD_TYPE_REPLY, frame, makePkt, takeFrames } from "../src/duml.ts";
import {
  g2RootSteps, g2SetSsidPacket, g2VersionPacket, isG2Ignored, isG2Reply, looksLikeG2Identity,
  parseG2Ssid, parseG2Version,
} from "../src/g2.ts";
import { enableAdb, enableG2InStock } from "../src/usb.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

test("Goggles 2 packets match the stock-mode protocol and gate on V01.05", () => {
  assert.equal(hex(g2VersionPacket(0x6101)), "550d04332abc01614000015424");
  const original = bytes("DJI-ZV900-0000");
  const steps = g2RootSteps(original);
  assert.deepEqual(steps.map((s) => s.label), ["inject", "flush", "restore", "confirm"]);
  assert.equal(hex(steps[0].packet),
    "5528040d2a1b03614007081a270a746f756368202f646174612f656e61626c655f7576630a278bd2");
  assert.equal(hex(steps[1].packet),
    "551604fc2a1b046140070808270a73796e630a2730c7");
  const payload = (p: Uint8Array) => Array.from(p.slice(11, p.length - 2));
  assert.deepEqual(payload(steps[2].packet), [original.length, ...original]);
  assert.deepEqual(payload(steps[3].packet), []);
  assert.deepEqual(payload(steps[0].packet), [26, ...bytes("'\ntouch /data/enable_uvc\n'")]);
  assert.deepEqual(payload(steps[1].packet), [8, ...bytes("'\nsync\n'")]);

  const version = parseG2Version(new Uint8Array([0, 18, ...bytes("zv900 gl Ver.05"), 0, 0, 70, 0, 0, 0]));
  assert.deepEqual(version, { build: 70, name: "zv900 gl Ver.05" });
  assert.equal(parseG2Version(new Uint8Array([0, 18, ...bytes("zv300 gl Ver.A"), 0, 0, 90, 0, 0, 0])), null);
  assert.deepEqual(parseG2Ssid(new Uint8Array([0, 3, 0x61, 0x62, 0x63])), bytes("abc"));
  assert.equal(parseG2Ssid(new Uint8Array([1, 3, 0x61, 0x62, 0x63])), null);
  assert.throws(() => g2RootSteps(bytes("bad'name")), /cannot be restored safely/);
  assert.throws(() => g2SetSsidPacket(1, new Uint8Array(0)), /network name/);

  assert.equal(g2FirmwareInfo(70).version, "01.05.0000");
  assert.equal(g2FirmwareInfo(81).version, "01.14.0000");
  assert.equal(g2FirmwareInfoFromBuild("10.00.81.84").version, "01.12.0000");
  assert.equal(g2FirmwareInfoFromBuild("10.00.81.84|ignored").version, "01.12.0000");
  assert.equal(g2FirmwareInfoFromBuild("unknown").version, null);
  assert.equal(looksLikeG2Identity("zv900", "01.05.0000"), true);
  assert.equal(looksLikeG2Identity("wm170", "01.12.0000"), true);
  assert.equal(looksLikeG2Identity("wm170", "01.00.1600"), false);
});

test("G2 reply matching and ignored command sets", () => {
  const packet = g2VersionPacket(0x6101);
  const reply = frame([g2Root.duml.version_target, g2Root.duml.sender, 0x01, 0x61, CMD_TYPE_REPLY, 0, 1, 0]);
  const { frames } = takeFrames(new Uint8Array([...packet, ...reply]));
  assert.equal(frames.length, 2);
  assert.equal(isG2Reply(frames[1], 0, 1, 0x6101, g2Root.duml.version_target), true);
  assert.equal(isG2Reply(frames[1], 0, 1, 0x6102, g2Root.duml.version_target), false);
  assert.equal(isG2Ignored(frames[1]), false);
  const ignored = frame([0x2a, 0x2a, 0x10, 0x27, CMD_TYPE_REPLY, 0, 129]);
  assert.equal(isG2Ignored(takeFrames(ignored).frames[0]), true);
});

test("takeFrames splits glued frames, skips garbage and keeps a partial tail", () => {
  const a = g2VersionPacket(1), b = g2SetSsidPacket(2, bytes("abc"));
  const blob = new Uint8Array([0x55, 0xff, ...a, ...b, ...a.slice(0, 5)]);
  const { frames, rest } = takeFrames(blob);
  assert.equal(frames.length, 2);
  assert.equal(frames[1].cmdSet, 7);
  assert.equal(frames[1].cmdId, 8);
  assert.deepEqual(Array.from(rest), Array.from(a.slice(0, 5)));
  const bad = makePkt(0x1b, 7, 8, [1, 0x61], 0x40, 3);
  bad[bad.length - 1] ^= 0xff;
  assert.equal(takeFrames(bad).frames.length, 0);
});

test("takeFrames rejects a bad header CRC before waiting for its advertised length", () => {
  const good = g2VersionPacket(1);
  const { frames, rest } = takeFrames(new Uint8Array([0x55, 0xff, 0x07, 0x00, ...good]));
  assert.equal(frames.length, 1);
  assert.equal(rest.length, 0);
});

class FakeG2Usb {
  productName = "Goggles 2";
  configuration = {
    interfaces: [{
      interfaceNumber: 4,
      alternates: [{
        interfaceClass: 0xff, interfaceSubclass: 0x43, interfaceProtocol: 1,
        endpoints: [
          { endpointNumber: 4, direction: "out", type: "bulk" },
          { endpointNumber: 5, direction: "in", type: "bulk" },
        ],
      }],
    }],
  };
  build = 70;
  readonly original = bytes("DJI-ZV900-0000");
  name = bytes("DJI-ZV900-0000");
  failRestore = false;
  answer = true;
  writes: Uint8Array[] = [];
  private inbox: Uint8Array[] = [];
  private waiters: ((v: Uint8Array | null) => void)[] = [];
  private closed = false;

  private push(data: Uint8Array) {
    const w = this.waiters.shift();
    if (w) w(data); else this.inbox.push(data);
  }

  private reply(sender: number, seq: number, cmdSet: number, cmdId: number, payload: Uint8Array) {
    this.push(frame([sender, 0x2a, seq & 0xff, (seq >> 8) & 0xff, CMD_TYPE_REPLY, cmdSet, cmdId, ...payload]));
  }

  private respond(req: Uint8Array) {
    const { frames } = takeFrames(req);
    for (const f of frames) {
      if (!this.answer) continue;
      if (f.receiver === g2Root.duml.version_target && f.cmdSet === 0 && f.cmdId === 1) {
        const name = bytes("zv900 gl Ver.05");
        const payload = new Uint8Array(24);
        payload[0] = 0; payload[1] = 18;
        payload.set(name, 2);
        payload[19] = this.build;
        this.reply(f.receiver, f.seq, f.cmdSet, f.cmdId, payload);
      } else if ((f.cmdSet === 0 && f.cmdId === 0x4f) || (f.receiver !== g2Root.duml.version_target && f.cmdSet === 0 && f.cmdId === 1)) {
        // Goggles 2 serves a 00/4F identity XML too; the host must recognize it and never send
        // the Goggles 3 ADB command.
        this.push(bytes('<dji><device id="zv900"><firmware formal="01.05.0000"/></device></dji>'));
      } else if (f.receiver === g2Root.duml.wireless_target && f.cmdSet === 7 && f.cmdId === 7) {
        this.reply(f.receiver, f.seq, f.cmdSet, f.cmdId, new Uint8Array([0, this.name.length, ...this.name]));
      } else if (f.receiver === g2Root.duml.wireless_target && f.cmdSet === 7 && f.cmdId === 8) {
        const next = f.payload.slice(1);
        const isRestore = next.length === this.original.length && next.every((v, i) => v === this.original[i]);
        if (!(this.failRestore && isRestore)) this.name = next;
        this.reply(f.receiver, f.seq, f.cmdSet, f.cmdId, new Uint8Array([0]));
      }
    }
  }

  async transferOut(_ep: number, data: BufferSource): Promise<USBOutTransferResult> {
    const src = data instanceof Uint8Array ? data : ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    const wire = src.slice();
    this.writes.push(wire);
    this.respond(wire);
    return { bytesWritten: wire.length, status: "ok" } as USBOutTransferResult;
  }

  async transferIn(_ep: number, _len: number): Promise<USBInTransferResult> {
    if (this.closed) throw new Error("closed");
    const data = this.inbox.length ? this.inbox.shift()! : await new Promise<Uint8Array | null>((resolve) => this.waiters.push(resolve));
    if (!data) throw new Error("closed");
    return { data: new DataView(data.buffer, data.byteOffset, data.byteLength), status: "ok" } as USBInTransferResult;
  }

  async open() { this.closed = false; }
  async selectConfiguration() {}
  async claimInterface(iface: number) { if (iface !== 4) throw new Error(`no interface ${iface}`); }
  async releaseInterface() {}

  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w(null);
  }
}

function g2Opts(log: string[] = [], confirm = async () => true) {
  return { log: (s: string) => log.push(s), confirmFirmware: confirm, pause: async () => {} };
}

test("Goggles 2 V01.05 creates the marker through the network name and restores it", async () => {
  const usb = new FakeG2Usb();
  const logs: string[] = [];
  const out = await enableG2InStock(usb as unknown as USBDevice, { iface: 4, epOut: 4, epIn: 5 }, g2Opts(logs));
  usb.close();
  assert.equal(out.matched, true);
  assert.equal(out.result?.needsPowerCycle, true);
  assert.equal(out.result?.platform, "zv900");
  assert.equal(out.result?.firmware.version, "01.05.0000");
  assert.equal(usb.writes.length, 6);
  const names = usb.writes.filter((w) => w[10] === 8 && w[9] === 7);
  assert.equal(names.length, 3);
  const namePayload = (w: Uint8Array) => Array.from(w.slice(11, w.length - 2));
  assert.deepEqual(namePayload(names[0]), [26, ...bytes("'\ntouch /data/enable_uvc\n'")]);
  assert.deepEqual(namePayload(names[1]), [8, ...bytes("'\nsync\n'")]);
  assert.deepEqual(namePayload(names[2]), [14, ...bytes("DJI-ZV900-0000")]);
  assert.equal(new TextDecoder().decode(usb.name), "DJI-ZV900-0000");
  assert.ok(logs.some((l) => l.includes("restored and confirmed")));
});

test("newer Goggles 2 firmware is refused before any network-name write", async () => {
  const usb = new FakeG2Usb();
  usb.build = 81;
  await assert.rejects(enableG2InStock(usb as unknown as USBDevice, { iface: 4, epOut: 4, epIn: 5 }, g2Opts()),
    /01\.14\.0000 \(10\.00\.81\.97\) cannot be rooted.*Nothing was written/);
  usb.close();
  assert.equal(usb.writes.length, 1, "only the version request was sent");

  const unknown = new FakeG2Usb();
  unknown.build = 99;
  await assert.rejects(enableG2InStock(unknown as unknown as USBDevice, { iface: 4, epOut: 4, epIn: 5 }, g2Opts()),
    /build field 99 cannot be rooted.*Nothing was written/);
  unknown.close();
  assert.equal(unknown.writes.length, 1, "only the version request was sent");
});

test("an unreadable or unsafe network name aborts before writing", async () => {
  const usb = new FakeG2Usb();
  usb.name = bytes("it's mine");
  await assert.rejects(enableG2InStock(usb as unknown as USBDevice, { iface: 4, epOut: 4, epIn: 5 }, g2Opts()),
    /contains a quote or a line break.*nothing was written/);
  usb.close();
  assert.equal(usb.writes.length, 2, "version and SSID read only");
});

test("declining the firmware gate stops before any network-name write", async () => {
  const usb = new FakeG2Usb();
  await assert.rejects(
    enableG2InStock(usb as unknown as USBDevice, { iface: 4, epOut: 4, epIn: 5 }, g2Opts([], async () => false)),
    /stopped before enabling ADB/,
  );
  usb.close();
  assert.equal(usb.writes.length, 2, "version and SSID read only");
});

test("if the original name cannot be confirmed after restoring it, the flow fails", async () => {
  const usb = new FakeG2Usb();
  usb.failRestore = true;
  await assert.rejects(enableG2InStock(usb as unknown as USBDevice, { iface: 4, epOut: 4, epIn: 5 }, g2Opts()),
    /could not be confirmed after restoring/);
  usb.close();
  assert.equal(usb.writes.length, 6, "all writes including restore and confirm were tried");
});

test("no version answer means this is not a Goggles 2 stock-mode flow", async () => {
  const usb = new FakeG2Usb();
  usb.answer = false;
  const out = await enableG2InStock(usb as unknown as USBDevice, { iface: 4, epOut: 4, epIn: 5 }, g2Opts());
  usb.close();
  assert.equal(out.matched, false);
  assert.equal(usb.writes.length, 1);
});

test("enableAdb falls back from a G2 identity XML and never sends the G3 ADB command", async () => {
  const usbDev = new FakeG2Usb();
  let confirmed = false;
  const result = await enableAdb({} as USB, {
    log: () => {},
    pick: async () => usbDev as unknown as USBDevice,
    confirmFirmware: async (fw) => { confirmed = fw.platform === "zv900" && fw.version === "01.05.0000"; return true; },
    pause: async () => {},
  });
  assert.equal(result.needsPowerCycle, true);
  assert.equal(result.platform, "zv900");
  assert.equal(confirmed, true);
  assert.ok(!usbDev.writes.some((w) => w[9] === 7 && w[10] === 100), "no Goggles 3 ADB-enable packet");
  const { frames } = takeFrames(new Uint8Array(usbDev.writes.flatMap((w) => Array.from(w))));
  assert.ok(frames.some((f) => f.cmdSet === 7 && f.cmdId === 8), "the G2 SSID writes ran");
});
