/// <reference types="w3c-web-usb" />
// The DUML pipe follows interface 4's own endpoints in every USB mode.
import assert from "node:assert/strict";
import { test } from "node:test";
import { enablePlan, frame, parseFrames } from "../src/duml.ts";
import { blackboxUnlock, device, firmware } from "../src/contract.ts";
import { UsbClaimError, enableAdb, resolvePipes } from "../src/usb.ts";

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
const ports = enablePlan(firmware.adb_cmd_id, []).ports;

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

// -- the O4 Air Unit's blackbox session-ADB unlock, over a scripted fake device -------------

const beacon = () => frame([0x48, 0x2a, 0x01, 0x00, 0x00, 0x00, 0x81, ...new TextEncoder().encode("ZA530"), 0x00]);
const rcFrame = (rc: number) => frame([0x1d, 0x0a, 0x00, 0x00, 0x40, 0x19, 0x31, rc]);

/** A stock-composition O4: queues the 1 Hz beacon, answers every 19/31 injection with rcFor's
 *  rc, and drops the pipe (transferIn rejects) once rcFor says "gone". */
function fakeAirUnit(rcFor: (client: string) => number | "gone") {
  const sent: string[] = [];
  const queue: Uint8Array[] = [beacon()];
  let pending: { resolve: (r: USBInTransferResult) => void; reject: (e: Error) => void } | null = null;
  let gone = false;
  const result = (bytes: Uint8Array) => ({ status: "ok", data: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) }) as USBInTransferResult;
  const pump = () => {
    const p = pending;
    if (!p) return;
    if (gone) { pending = null; p.reject(new Error("device disconnected")); }
    else if (queue.length) { pending = null; p.resolve(result(queue.shift()!)); }
  };
  const d = {
    productName: "O4 Air Unit",
    ...fakeDevice([bulkIf(4, 4, 5)]),
    open: () => Promise.resolve(),
    selectConfiguration: () => Promise.resolve(),
    claimInterface: () => Promise.resolve(),
    releaseInterface: () => Promise.resolve(),
    close: () => Promise.resolve(),
    transferOut: (_ep: number, data: BufferSource) => {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
      const f = parseFrames(bytes)[0];
      const len = f.payload[3];
      const client = new TextDecoder().decode(f.payload.slice(4, 4 + len));
      sent.push(client);
      const rc = rcFor(client);
      if (rc === "gone") gone = true;
      else queue.push(rcFrame(rc));
      pump();
      return Promise.resolve({ bytesWritten: bytes.length } as USBOutTransferResult);
    },
    transferIn: (_ep: number, _n: number): Promise<USBInTransferResult> => {
      if (gone) return Promise.reject(new Error("device disconnected"));
      if (queue.length) return Promise.resolve(result(queue.shift()!));
      return new Promise((resolve, reject) => { pending = { resolve, reject }; });
    },
  };
  return { device: d as unknown as USBDevice, sent };
}

const enable = (air: { device: USBDevice }, confirmFirmware: () => Promise<boolean> = () => Promise.resolve(true)) =>
  enableAdb({} as USB, { log: () => {}, pick: () => Promise.resolve(air.device), confirmFirmware });

test("O4 Air Unit: the blackbox unlock recon-gates, stages, verifies and runs the ADB script", async () => {
  const bb = blackboxUnlock("za530")!;
  const air = fakeAirUnit((client) => client.startsWith("foo;sh ") ? "gone" : 0x00);
  let confirmCalled = false;
  const r = await enable(air, () => { confirmCalled = true; return Promise.resolve(true); });
  assert.equal(r.alreadyEnabled, false);
  assert.equal(r.platform, "za530");
  assert.equal(r.deviceName, "ZA530");
  assert.equal(confirmCalled, false, "the beacon carries no firmware version; the recon probes are the gate");
  const sent = air.sent;
  assert.ok(sent[0].includes("id -u"), "recon probes go first");
  const iw = sent.findIndex((s) => s.includes("echo '"));
  const iv = sent.findIndex((s) => s === `foo;test -f ${bb.scriptPath}`);
  assert.ok(sent[iw].includes(device.usb.config_adb_air), "the script returns to the contract's ADB composition");
  assert.ok(sent[iw].includes(bb.scriptPath));
  assert.ok(iw > 0 && iw < iv, "write after recon, verify after write");
  assert.equal(sent.at(-1), `foo;sh ${bb.scriptPath}`, "the run step goes last");
});

test("O4 Air Unit: a failed verify aborts before the run step", async () => {
  const bb = blackboxUnlock("za530")!;
  const air = fakeAirUnit((client) =>
    client === `foo;test -f ${bb.scriptPath}` ? 0xe8 : client.startsWith("foo;sh ") ? "gone" : 0x00);
  await assert.rejects(enable(air), /did not land/);
  assert.ok(!air.sent.some((s) => s.startsWith("foo;sh ")), "the run step never went out");
});

test("O4 Air Unit: a failed required recon probe writes nothing", async () => {
  const air = fakeAirUnit((client) => client.includes("id -u") ? 0xd6 : client.startsWith("foo;sh ") ? "gone" : 0x00);
  await assert.rejects(enable(air), /recon probe "uid 0" failed \(filtered\)/);
  assert.ok(!air.sent.some((s) => s.includes("echo '")), "nothing was written");
});

test("O4 Air Unit: exporter-busy (d7) replies are paced through, not a verdict", async () => {
  let busy = true;
  const air = fakeAirUnit((client) => {
    if (client.includes("id -u") && busy) { busy = false; return 0xd7; }
    return client.startsWith("foo;sh ") ? "gone" : 0x00;
  });
  const r = await enable(air);
  assert.equal(r.platform, "za530");
  assert.equal(air.sent.filter((s) => s.includes("id -u")).length, 2, "re-sent once the exporter idled");
});

test("O4 Air Unit: no claimable DUML interface is a UsbClaimError", async () => {
  const air = fakeAirUnit(() => 0x00);
  air.device.claimInterface = () => Promise.reject(new Error("busy"));
  await assert.rejects(enable(air), UsbClaimError);
  assert.equal(air.sent.length, 0);
});
