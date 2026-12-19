import assert from "node:assert/strict";
import { test } from "node:test";
import { AdbDaemonTransport } from "@yume-chan/adb";
import { AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import { AdbGoggles } from "#core/goggles.ts";
import { HANDSHAKE_MS, WebAdbDevice } from "../src/lib/webadb.ts";

test("an in-place WebADB reconnect cannot swap the goggles behind revealed settings", async (t) => {
  const opened: string[] = [];
  const usb = (serial: string) => ({ serial, raw: { vendorId: 1, serialNumber: serial }, async connect() { opened.push(serial); } });
  const a = usb("goggles-a"), b = usb("goggles-b"), aBack = usb("goggles-a");
  let granted = [a, b];
  const manager = { async getDevices() { return granted; } };
  const saved = Object.getOwnPropertyDescriptor(AdbDaemonWebUsbDeviceManager, "BROWSER")!;
  Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", { value: manager });
  t.after(() => Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", saved));
  t.mock.method(AdbDaemonTransport, "authenticate", async ({ serial }: { serial: string }) =>
    ({ serial, clientFeatures: [], async close() {} }));
  t.mock.method(WebAdbDevice.prototype, "sh", async function (this: WebAdbDevice, cmd: string) {
    const out = cmd.startsWith("getenforce") ? "Permissive" : cmd.includes("config get ")
      ? JSON.stringify({ ok: true, config: { ap_psk: `fixture-${this.adb.serial}` } }) : "";
    return { code: 0, out };
  });

  const dev = await WebAdbDevice.connect(false);
  const settings = new AdbGoggles(dev);
  assert.equal((await settings.getConfig("network")).ap_psk, "fixture-goggles-a");
  granted = [b, aBack];
  await dev.reconnect();
  assert.equal((await settings.getConfig("network")).ap_psk, "fixture-goggles-a");
  assert.deepEqual(opened, [a.serial, aBack.serial]);
  assert.equal(dev.usb, aBack.raw);
  assert.equal(dev.adb.serial, a.serial);
});

test("an ADB handshake that gets no answer is tried once more on a reset connection, then fails", async (t) => {
  const calls: string[] = [];
  const raw = {
    vendorId: 1, serialNumber: "goggles-a",
    async close() { calls.push("close"); },
    async clearHalt(dir: string) { calls.push(`clearHalt ${dir}`); },
  };
  const connection = { inEndpoint: { endpointNumber: 1 }, outEndpoint: { endpointNumber: 2 } };
  const device = { serial: "goggles-a", raw, async connect() { calls.push("connect"); return connection; } };
  const saved = Object.getOwnPropertyDescriptor(AdbDaemonWebUsbDeviceManager, "BROWSER")!;
  Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", { value: { async getDevices() { return [device]; } } });
  t.after(() => Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", saved));
  t.mock.method(WebAdbDevice.prototype, "sh", async (cmd: string) => ({ code: 0, out: cmd.startsWith("getenforce") ? "Permissive" : "" }));
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let answers = [false, true];
  let asked = 0;
  t.mock.method(AdbDaemonTransport, "authenticate", () => {
    calls.push("CNXN");
    asked++;
    return answers.shift() ? Promise.resolve({ serial: "goggles-a", clientFeatures: [], async close() {} }) : new Promise(() => {});
  });
  const unanswered = async (n: number) => {
    while (asked < n) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(HANDSHAKE_MS);
  };

  const first = WebAdbDevice.connect(false);
  await unanswered(1);
  await first;
  assert.deepEqual(calls, ["connect", "CNXN", "close", "connect", "clearHalt in", "clearHalt out", "CNXN"]);

  answers = [false, false];
  asked = 0;
  calls.length = 0;
  const second = WebAdbDevice.connect(false);
  await unanswered(1);
  await unanswered(2);
  await assert.rejects(second, /did not answer/);
  assert.equal(calls.at(-1), "close");
});

test("WebADB connects to Goggles 2 read-only: model, firmware and SELinux are read without memory writes", async (t) => {
  const calls: string[] = [];
  let closed = 0;
  const raw = { vendorId: 1, serialNumber: "goggles-2" };
  const device = { serial: "goggles-2", raw, async connect() { return { inEndpoint: { endpointNumber: 1 }, outEndpoint: { endpointNumber: 2 } }; } };
  const saved = Object.getOwnPropertyDescriptor(AdbDaemonWebUsbDeviceManager, "BROWSER")!;
  Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", { value: { async getDevices() { return [device]; } } });
  t.after(() => Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", saved));
  t.mock.method(AdbDaemonTransport, "authenticate", async () => ({ serial: "goggles-2", clientFeatures: [], async close() { closed++; } }));
  t.mock.method(WebAdbDevice.prototype, "sh", async (cmd: string) => {
    calls.push(cmd);
    if (cmd.startsWith("getprop ro.product.device")) return { code: 0, out: "e3t_zv900\n" };
    if (cmd.startsWith("getprop ro.dji.build.version")) return { code: 0, out: "10.00.81.84\n" };
    if (cmd.startsWith("getenforce")) return { code: 0, out: "Permission denied\n" };
    return { code: 0, out: "" };
  });
  const dev = await WebAdbDevice.connect(false);
  assert.equal(dev.firmware?.platform, "zv900");
  assert.equal(dev.firmware?.version, "01.12.0000");
  assert.equal(dev.firmware?.platformSupported, false);
  assert.equal(dev.permissive, false);
  assert.equal(closed, 0, "the read-only connection stays open");
  assert.ok(!calls.some((c) => /devmem|mount|runcon/.test(c)), "no device-changing command");
  await dev.close();
  assert.equal(closed, 1);
});
