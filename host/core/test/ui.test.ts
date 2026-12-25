// The host's UI press script and device transport pick the Goggles 2 touchpad gestures.
import assert from "node:assert/strict";
import { test } from "node:test";
import { g2FirmwareInfoFromBuild, type FirmwareInfo } from "../src/contract.ts";
import type { Device } from "../src/device.ts";
import { deviceTransport, pressScript } from "../src/ui.ts";

const entry = { pid: 123, keys: 0, dropped: 0 };

test("pressScript embeds the Goggles 2 touchpad script when given the G2 platform", () => {
  const g2 = pressScript(["BACK"], entry, 1000, "tok", "/tmp/state", "/tmp/req", "zv900");
  assert.match(g2, /sendevent \/dev\/input\/event7 3 53 580/);
  assert.match(g2, /sleep 0\.10/);
  assert.doesNotMatch(g2, /sendevent \/dev\/input\/event3 1 103/);
  assert.ok(g2.length < 8192, "the G2 BACK press script fits the shellExec command field");
  const g3 = pressScript(["BACK"], entry, 1000, "tok", "/tmp/state", "/tmp/req");
  assert.match(g3, /sendevent \/dev\/input\/event0 1 158 1/);
  assert.doesNotMatch(g3, /event7 3 53/);
});

test("deviceTransport uses the connected firmware's key platform", async () => {
  const commandsFor = async (firmware?: FirmwareInfo) => {
    const commands: string[] = [];
    const dev: Device = {
      label: "fake",
      firmware,
      async sh(cmd) { commands.push(cmd); return { out: "done 0 4\n@@state\n", code: 0 }; },
      async push() {},
      async pull() { return new Uint8Array(); },
    };
    await deviceTransport(dev, "tok").press(["BACK"], entry, 100);
    return commands;
  };
  const g2Commands = await commandsFor(g2FirmwareInfoFromBuild("10.00.81.84"));
  assert.equal(g2Commands.length, 1);
  assert.match(g2Commands[0], /sendevent \/dev\/input\/event7 3 53 580/);
  assert.ok(!g2Commands[0].includes("event0 1 158"));

  const g3Commands = await commandsFor(undefined);
  assert.match(g3Commands[0], /sendevent \/dev\/input\/event0 1 158 1/);
  assert.ok(!g3Commands[0].includes("event7 3 53"));
});
