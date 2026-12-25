// `tg adb` on a Goggles 2 in stock mode: the V01.05 root-ADB confirmation, --yes, and the
// power-cycle message instead of waiting for ADB.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { g2Root } from "../../core/src/contract.ts";
import { CMD_TYPE_REPLY, frame, takeFrames } from "../../core/src/duml.ts";
import { main } from "../src/cli.ts";

const bytes = (s: string) => new TextEncoder().encode(s);

/** The stock-mode Goggles 2 USB device of host/core/test/g2.test.ts. */
class FakeG2Usb {
  vendorId = 11427;
  serialNumber = "g2";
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
      if (f.receiver === g2Root.duml.version_target && f.cmdSet === 0 && f.cmdId === 1) {
        const name = bytes("zv900 gl Ver.05");
        const payload = new Uint8Array(24);
        payload[0] = 0; payload[1] = 18;
        payload.set(name, 2);
        payload[19] = this.build;
        this.reply(f.receiver, f.seq, f.cmdSet, f.cmdId, payload);
      } else if ((f.cmdSet === 0 && f.cmdId === 0x4f) || (f.receiver !== g2Root.duml.version_target && f.cmdSet === 0 && f.cmdId === 1)) {
        this.push(bytes('<dji><device id="zv900"><firmware formal="01.05.0000"/></device></dji>'));
      } else if (f.receiver === g2Root.duml.wireless_target && f.cmdSet === 7 && f.cmdId === 7) {
        this.reply(f.receiver, f.seq, f.cmdSet, f.cmdId, new Uint8Array([0, this.name.length, ...this.name]));
      } else if (f.receiver === g2Root.duml.wireless_target && f.cmdSet === 7 && f.cmdId === 8) {
        this.name = f.payload.slice(1);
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

test("tg adb asks --yes for Goggles 2 V01.05 and prints the power-cycle message", async () => {
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "usb") return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class WebUSB {
            async getDevices() { return globalThis.__fakeG2 ? [globalThis.__fakeG2] : []; }
            addEventListener() {}
            removeEventListener() {}
            getDeviceList() { return []; }
          }`)}`,
        shortCircuit: true,
      };
      return next(specifier, context);
    },
  });
  const fx = globalThis as unknown as { __fakeG2?: FakeG2Usb };
  try {
    fx.__fakeG2 = new FakeG2Usb();
    const declined: string[] = [];
    const code1 = await main(["adb", "--serial=g2"], (text) => { declined.push(text); });
    assert.equal(code1, 1);
    assert.ok(declined.some((t) => /DJI Goggles 2 01\.05\.0000 \(zv900\): this briefly changes the Wi-Fi network name .*needs a power-cycle afterwards; pass --yes to continue/.test(t)), declined.join("\n"));
    assert.equal(fx.__fakeG2.writes.filter((w) => w[9] === 7 && w[10] === 8).length, 0, "no network-name write before --yes");

    fx.__fakeG2 = new FakeG2Usb();
    const accepted: string[] = [];
    const code2 = await main(["adb", "--serial=g2", "--yes"], (text) => { accepted.push(text); });
    assert.equal(code2, 0, accepted.join("\n"));
    assert.ok(accepted.some((t) => t.includes("root ADB prepared for DJI Goggles 2 01.05.0000; power the goggles off and on, then connect again")), accepted.join("\n"));
    assert.equal(fx.__fakeG2.writes.filter((w) => w[9] === 7 && w[10] === 8).length, 3, "inject, flush and restore were sent");
  } finally {
    hook.deregister();
    delete fx.__fakeG2;
  }
});
