// Model detection and the refusal of models this build cannot install or run (Goggles 2, zv900).
import assert from "node:assert/strict";
import { test } from "node:test";
import { device, firmwareInfo, platformFirmwareInfo, platformFromProduct, platformInfo } from "../src/contract.ts";
import { connected, requireSupportedPlatform } from "../src/selinux.ts";
import { install, reloadSession, setBootMode, setConfig, setSafeMode, startSession, uninstall, writeData } from "../src/install.ts";
import type { Device } from "../src/device.ts";

function reported(product: string, build = "10.00.81.84") {
  const commands: string[] = [];
  const unexpected = async (cmd: string): Promise<never> => {
    commands.push(cmd);
    throw new Error(`unexpected device command: ${cmd}`);
  };
  const dev: Device & { commands: string[] } = {
    label: "goggles 2",
    commands,
    async sh(cmd) {
      commands.push(cmd);
      if (/^getprop ro\.product\.device/.test(cmd)) return { out: `${product}\n`, code: 0 };
      if (/^getprop ro\.dji\.build\.version/.test(cmd)) return { out: `${build}\n`, code: 0 };
      if (/^getenforce/.test(cmd)) return { out: "getenforce: Couldn't get enforcing status: Permission denied\n", code: 0 };
      return unexpected(cmd) as Promise<never>;
    },
    push: unexpected,
    pull: unexpected,
  };
  return dev;
}

test("contract names Goggles 2 separately from this build's target", () => {
  assert.equal(device.platform, "zv902");
  assert.deepEqual(platformInfo("zv902"), { id: "zv902", name: "DJI Goggles 3", product: "e3t_zv902", supported: true });
  assert.deepEqual(platformInfo("zv900"), { id: "zv900", name: "DJI Goggles 2", product: "e3t_zv900", supported: false });
  assert.equal(platformInfo("missing"), null);
  assert.deepEqual(platformFromProduct(""), { id: "zv902", name: "DJI Goggles 3", product: "e3t_zv902", supported: true });
  assert.equal(platformFromProduct(" E3T_ZV900 ").id, "zv900");
  assert.equal(platformFromProduct("e3t_zv900").supported, false);
  assert.deepEqual(platformFromProduct("e3t_other"), { id: "e3t_other", name: "Unknown goggles", product: "e3t_other", supported: false });
  const g2 = platformFirmwareInfo(platformFromProduct("e3t_zv900"), null);
  assert.equal(g2.platform, "zv900");
  assert.equal(g2.platformSupported, false);
  assert.deepEqual(g2.selinuxState, []);
  assert.equal(g2.bootStart, false);
  assert.equal(firmwareInfo("01.00.1600").platformSupported, true);
});

test("connecting to Goggles 2 reads model, firmware and SELinux read-only and never touches memory, /vendor or /cache", async () => {
  const dev = reported("e3t_zv900");
  await connected(dev);
  assert.equal(dev.firmware?.platform, "zv900");
  assert.equal(dev.firmware?.platformName, "DJI Goggles 2");
  assert.equal(dev.firmware?.version, "01.12.0000");
  assert.equal(dev.firmware?.platformSupported, false);
  assert.equal(dev.permissive, false);
  assert.ok(dev.commands.every((c) => /^(getprop ro\.(product\.device|dji\.build\.version)|getenforce)/.test(c)), dev.commands.join("\n"));
  assert.ok(!dev.commands.some((c) => /devmem|\/vendor|\/cache|runcon/.test(c)));
  assert.throws(() => requireSupportedPlatform(dev), /DJI Goggles 2 \(zv900\) is recognized, but this build of tinkerglass has no installer or mod runtime for it yet; it supports DJI Goggles 3 \(zv902\) only\. Nothing was changed on the goggles\./);
});

test("every install or session step refuses Goggles 2 before talking to the device", async () => {
  const dev = reported("e3t_zv900");
  await connected(dev);
  const before = dev.commands.length;
  const why = /DJI Goggles 2 \(zv900\) is recognized, but this build of tinkerglass has no installer or mod runtime for it yet/;
  const bundle = {
    meta: { schema: 2 as const, name: "tinkerglass" as const, version: "0.1.0", sdk: device.sdk,
      runtime: { files: [] }, mods: [] },
    files: new Map<string, Uint8Array>(),
    source: "local" as const,
  };
  const opts = { firmware: dev.firmware!, target: "vendor" as const, log: () => {} };
  await assert.rejects(install(dev, bundle, { mods: [], bootStart: false }, opts), why);
  await assert.rejects(startSession(dev, { log: () => {} }), why);
  await assert.rejects(reloadSession(dev, { log: () => {} }), why);
  await assert.rejects(setBootMode(dev, "on"), why);
  await assert.rejects(setBootMode(dev, "never"), why);
  await assert.rejects(setSafeMode(dev, true), why);
  await assert.rejects(uninstall(dev, false, () => {}), why);
  await assert.rejects(setConfig(dev, "background", { enabled: "0" }), why);
  await assert.rejects(writeData(dev, "background", "image", new Uint8Array()), why);
  assert.equal(dev.commands.length, before, "no command reached the goggles");
});
