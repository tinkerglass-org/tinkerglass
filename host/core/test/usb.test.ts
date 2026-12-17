/// <reference types="w3c-web-usb" />
// The DUML pipe follows interface 4's own endpoints in every USB mode; ADB is enabled only on a
// model the contract names.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DUML_PORTS, handshakePlan } from "../src/duml.ts";
import { enableAdb, resolvePipes } from "../src/usb.ts";

type If = { n: number; cls: [number, number, number]; eps: [number, "in" | "out"][] };
function fakeDevice(ifs: If[]): USBDevice {
  const interfaces = ifs.map((i) => ({
    interfaceNumber: i.n,
    alternates: [{
      interfaceClass: i.cls[0], interfaceSubclass: i.cls[1], interfaceProtocol: i.cls[2],
      endpoints: i.eps.map(([endpointNumber, direction]) => ({ endpointNumber, direction, type: "bulk" })),
    }],
  }));
  return { configuration: { interfaces } } as unknown as USBDevice;
}
const bulkIf = (n: number, out: number, inp: number, cls: [number, number, number] = [0xff, 0x43, 1]): If =>
  ({ n, cls, eps: [[out, "out"], [inp, "in"]] });
const ports = DUML_PORTS;

test("stock mode: interface 4 with endpoints 4 OUT / 5 IN", () => {
  // rndis 0-1, mass storage 2, DJI bulk 3-7 (as read from the goggles)
  const d = fakeDevice([
    { n: 0, cls: [0xe0, 1, 3], eps: [[2, "in"]] }, { n: 1, cls: [0x0a, 0, 0], eps: [[1, "in"], [1, "out"]] },
    { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [2, "out"]] },
    bulkIf(3, 3, 4), bulkIf(4, 4, 5), bulkIf(5, 5, 6), bulkIf(6, 6, 7), bulkIf(7, 7, 8),
  ]);
  assert.deepEqual(resolvePipes(d, ports)[0], { iface: 4, epOut: 4, epIn: 5 });
});

test("tinkerglass mode: interface 4 with endpoints 4 OUT / 5 IN, as in stock", () => {
  // rndis 0-1, mass storage 2, DJI bulk 3, DUML 4, placeholders 5-7 without endpoints, ADB 8,
  // control 0 at 9, control 1 at 10, video at 11 (endpoints as read from the goggles)
  const none = (n: number): If => ({ n, cls: [0xff, 0x43, 1], eps: [] });
  const d = fakeDevice([
    { n: 0, cls: [0xe0, 1, 3], eps: [[2, "in"]] }, { n: 1, cls: [0x0a, 0, 0], eps: [[1, "in"], [1, "out"]] },
    { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [2, "out"]] },
    bulkIf(3, 3, 4), bulkIf(4, 4, 5), none(5), none(6), none(7),
    bulkIf(8, 5, 6, [0xff, 0x42, 1]), bulkIf(9, 6, 7, [0xff, 0x54, 1]), bulkIf(10, 7, 8, [0xff, 0x54, 2]),
    bulkIf(11, 8, 9, [0xff, 0x54, 3]),
  ]);
  assert.deepEqual(resolvePipes(d, ports)[0], { iface: 4, epOut: 4, epIn: 5 });
});

test("an older tinkerglass layout: interface 4 keeps DUML but its endpoints move to 5 / 5", () => {
  // control 0, control 1, mass storage, DJI bulk 3-7, ADB 8, video 9 (as enumerated on Windows)
  const d = fakeDevice([
    bulkIf(0, 1, 1, [0xff, 0x54, 1]), bulkIf(1, 2, 2, [0xff, 0x54, 2]),
    { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [3, "out"]] },
    bulkIf(3, 4, 4), bulkIf(4, 5, 5), bulkIf(5, 6, 6), bulkIf(6, 7, 7), bulkIf(7, 8, 8),
    bulkIf(8, 9, 9, [0xff, 0x42, 1]), bulkIf(9, 10, 10, [0xff, 0x54, 3]),
  ]);
  assert.deepEqual(resolvePipes(d, ports)[0], { iface: 4, epOut: 5, epIn: 5 });
});

/** Goggles in the stock mode that answer the handshake with `id` and switch to ADB when the
 *  enable command arrives. */
function dumlGoggles(id: string) {
  const sent: Uint8Array[] = [];
  const listeners = new Set<(e: { device: unknown }) => void>();
  let answered = false;
  const d = {
    productName: "Goggles", configuration: null as unknown,
    open: async () => {}, close: async () => {},
    selectConfiguration: async () => { d.configuration = fakeDevice([bulkIf(4, 4, 5)]).configuration; },
    claimInterface: async () => {}, releaseInterface: async () => {},
    transferOut: async (_ep: number, data: Uint8Array) => {
      sent.push(data);
      if (data[9] === 0x07) for (const l of listeners) l({ device: d });   // the WMS command set: re-enumerates
      return { status: "ok", bytesWritten: data.length };
    },
    transferIn: async () => {
      if (answered) return new Promise(() => {});
      answered = true;
      const xml = `<dji><device id="${id}"><firmware formal="01.00.1600"/></device></dji>`;
      return { status: "ok", data: new DataView(new TextEncoder().encode(xml).buffer) };
    },
  };
  const usb = {
    addEventListener: (_: string, l: (e: { device: unknown }) => void) => listeners.add(l),
    removeEventListener: (_: string, l: (e: { device: unknown }) => void) => listeners.delete(l),
  };
  return { usb: usb as unknown as USB, pick: async () => d as unknown as USBDevice, sent };
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const handshakeHex = new Set(handshakePlan().handshake.map(hex));

test("Goggles 3 (DUML device id zv902, as read from the goggles): the known command enables ADB", async () => {
  const g = dumlGoggles("zv902");
  const r = await enableAdb(g.usb, { log: () => {}, pick: g.pick, confirmFirmware: async () => true });
  assert.equal(r.firmware.model, "g3");
  assert.equal(r.cmdId, 100);
  const extra = g.sent.filter((p) => !handshakeHex.has(hex(p)));
  assert.equal(extra.length, 1);
  assert.equal(extra[0][10], 100);
});

for (const id of ["zv300", "wm170"]) {
  test(`DUML device id ${id} (no verified model): nothing but the handshake is sent, and the error says why`, async () => {
    const g = dumlGoggles(id);
    let asked = false;
    await assert.rejects(enableAdb(g.usb, { log: () => {}, pick: g.pick, allowScan: true, confirmFirmware: async () => (asked = true) }),
      new RegExp(`^Error: these goggles \\(DUML device id ${id}\\) are not a known model: nothing was sent to enable ADB$`));
    assert.ok(g.sent.length > 0 && g.sent.every((p) => handshakeHex.has(hex(p))), "handshake packets only");
    assert.equal(asked, false, "not even asked about the firmware");
  });
}
