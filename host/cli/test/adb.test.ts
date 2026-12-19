import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { device } from "../../core/src/contract.ts";
import { frame } from "../../core/src/duml.ts";
import "../src/commands.ts";
import { commands } from "../src/registry.ts";

test("tg adb --serial opens only the matching DJI USB device, never a fallback", async () => {
  const fake = `export class WebUSB {
    async getDevices() {
      return [[${device.usb.vid}, "other"], [${device.usb.vid}, "chosen"], [0, "missing"]].map(([vendorId, serialNumber]) => ({
        vendorId, serialNumber, productName: "Goggles", async open() { throw Error("opened " + serialNumber); }
      }));
    }
  }`;
  const hook = registerHooks({ resolve(specifier, context, next) {
    return specifier === "usb" ? { url: `data:text/javascript,${encodeURIComponent(fake)}`, shortCircuit: true }
      : next(specifier, context);
  } });
  try {
    const adb = async (serial: string) => commands.adb.run({ cmd: "adb", pos: [], json: false,
      flags: new Map([["serial", serial]]) }, () => {});
    await assert.rejects(adb("chosen"), { message: "opened chosen" });
    await assert.rejects(adb("missing"), /no DJI USB device matches/);
  } finally {
    hook.deregister();
  }
});

test("tg adb refuses an unrecognized device and names the flag; --yes does not stand in for it", async () => {
  const reply = [...frame([0xbc, 0x2a, 0x14, 0x27, 0xc0, 0x00, 0x4f, ...new TextEncoder().encode('<dji><device id="wm170" formal="01.00.1600"/></dji>')])];
  const fake = `globalThis.tgSent = [];
  export class WebUSB {
    async getDevices() {
      let replies = [new Uint8Array(${JSON.stringify(reply)})];
      return [{
        vendorId: ${device.usb.vid}, productName: "Goggles", configuration: { interfaces: [] },
        async open() {}, async close() {}, async claimInterface() {}, async releaseInterface() {},
        async transferIn() { if (!replies.length) throw Error("no data"); return { data: new DataView(replies.pop().buffer) }; },
        async transferOut(ep, data) { globalThis.tgSent.push(data[9]); },
      }];
    }
  }`;
  const hook = registerHooks({ resolve(specifier, context, next) {
    return specifier === "usb" ? { url: `data:text/javascript,${encodeURIComponent(fake)}`, shortCircuit: true }
      : next(specifier, context);
  } });
  try {
    const adb = async (...flags: [string, string | true][]) => commands.adb.run({ cmd: "adb", pos: [], json: false, flags: new Map(flags) }, () => {});
    await assert.rejects(adb(["yes", true]), /id "wm170".*--accept-unknown-device/);
    const sent = (globalThis as unknown as { tgSent: number[] }).tgSent;
    assert.ok(sent.length > 0 && sent.every((cmdSet) => cmdSet === 0), "only the handshake was sent");
    await assert.rejects(adb(["accept-unknown-device", "false"]), /takes no value/);
  } finally {
    hook.deregister();
  }
});
