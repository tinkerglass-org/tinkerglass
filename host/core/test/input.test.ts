// Buttons/touch gestures injected by the host (`tg dev key`, `tg ui`, web Remote).
import assert from "node:assert/strict";
import { test } from "node:test";
import { g2FirmwareInfoFromBuild } from "../src/contract.ts";
import type { Device } from "../src/device.ts";
import { keyPlatform, keyScript, pressKeys } from "../src/input.ts";

test("Goggles 3 key script uses the contract evdev key", () => {
  const down = keyScript("DOWN", "tap", 100, "zv902");
  assert.match(down, /sendevent \/dev\/input\/event3 1 103 1 && sendevent \/dev\/input\/event3 0 0 0/);
  assert.match(down, /sleep 0\.10/);
});

test("Goggles 2 key script drives the touchpad with tap, swipe and two-finger gestures", () => {
  const tap = keyScript("OK", "tap", 100, "zv900");
  assert.match(tap, /sendevent "\$tg_pad" 3 57 1/);
  assert.match(tap, /3 53 660/);
  assert.match(tap, /sleep 0\.10/);
  assert.match(tap, /3 57 -1/);
  const down = keyScript("DOWN", "tap", 100, "zv900");
  assert.match(down, /3 54 1122/);
  assert.doesNotMatch(down, /3 53 1122/);
  const left = keyScript("LEFT", "tap", 100, "zv900");
  assert.match(left, /3 53 198/);
  const back = keyScript("BACK", "tap", 100, "zv900");
  assert.match(back, /3 57 1/);
  assert.match(back, /3 57 2/);
  assert.match(back, /3 53 580/);
  assert.match(back, /3 53 740/);
  assert.match(back, /3 57 -1/);
  // down/up use the touchpad slots, not the Goggles 3 key nodes
  const downState = keyScript("OK", "down", 100, "zv900");
  assert.match(downState, /3 57 1/);
  assert.equal(keyScript("OK", "up", 100, "zv900").includes("3 57 -1"), true);
  assert.ok(!tap.includes("event0") && !tap.includes("event3"));
});

test("the platform comes from the connected firmware", () => {
  assert.equal(keyPlatform({ firmware: { platform: "zv900" } }), "zv900");
  assert.equal(keyPlatform({ firmware: { platform: "zv902" } }), "zv902");
  assert.equal(keyPlatform({ firmware: { platform: "zv300" } }), "zv902");
  assert.equal(keyPlatform(undefined), "zv902");
});

test("pressKeys sends the Goggles 2 touchpad script for G2 firmware and evdev for G3", async () => {
  for (const [platform, expectation] of [[g2FirmwareInfoFromBuild("10.00.81.84"), /"\$tg_pad" 3 57 1/], [undefined, /event3 1 103 1/]] as const) {
    const cmds: string[] = [];
    const dev: Device = {
      label: "fake",
      firmware: platform,
      async sh(cmd) { cmds.push(cmd); return { out: "", code: 0 }; },
      async push() {},
      async pull() { return new Uint8Array(); },
    };
    await pressKeys(dev, ["DOWN", "OK"], { gapMs: 0 });
    assert.equal(cmds.length, 1);
    assert.match(cmds[0], expectation);
  }
});

test("G2 input follows the named touchpad and fails closed on missing or duplicate pads", { skip: process.platform === "win32" }, async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const root = mkdtempSync(join(tmpdir(), "tg-g2-input-"));
  try {
    const run = () => spawnSync("sh", ["-c", 'sendevent() { echo "$1"; }; ' +
      keyScript("OK", "tap", 50, "zv900").replace("/sys/class/input", '"$MOCK_SYS"')],
    { encoding: "utf8", env: { ...process.env, MOCK_SYS: root } });
    const put = (id: number, name: string) => {
      const dir = join(root, "event" + id, "device");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "name"), name + "\n");
    };
    put(7, "wheel_keys");
    assert.notEqual(run().status, 0);
    put(4, "cyttsp5_mt");
    assert.deepEqual([...new Set(run().stdout.trim().split("\n"))], ["/dev/input/event4"]);
    put(7, "cyttsp5_mt");
    assert.notEqual(run().status, 0);
    put(4, "wheel_keys");
    assert.deepEqual([...new Set(run().stdout.trim().split("\n"))], ["/dev/input/event7"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
