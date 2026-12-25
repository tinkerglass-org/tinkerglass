// Goggles 2 firmware detection and the build-scoped SELinux switch helpers.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { firmwareInfo, g2FirmwareInfoFromBuild, g2Root } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import {
  connected, g2DevmemScript, g2SelinuxSwitch, platformUnsupported, prepareG2Selinux,
  requireSupportedPlatform, stayedEnforcing,
} from "../src/selinux.ts";

function propsDevice(props: Record<string, string>): Device & { commands: string[] } {
  const dev = {
    label: "mock",
    commands: [] as string[],
    async sh(cmd: string): Promise<ShellResult> {
      dev.commands.push(cmd);
      const gp = /^getprop\s+(\S+)$/.exec(cmd.trim());
      if (gp) return { out: `${props[gp[1]] ?? ""}\n`, code: 0 };
      if (/^getenforce/.test(cmd)) return { out: "getenforce: Permission denied\n", code: 0 };
      return { out: "", code: 0 };
    },
    async push() { throw new Error("unexpected push"); },
    async pull() { throw new Error("unexpected pull"); },
  };
  return dev;
}

test("connected detects Goggles 2 and records its verified or read-only firmware", async () => {
  const verified = propsDevice({ "ro.product.device": "e3t_zv900", "ro.dji.build.version": "10.00.81.84" });
  await connected(verified);
  assert.deepEqual(
    [verified.firmware?.platform, verified.firmware?.version, verified.firmware?.build, verified.firmware?.status,
      verified.firmware?.latest, verified.firmware?.installLayout, verified.firmware?.platformSupported, verified.firmware?.bootStart],
    ["zv900", "01.12.0000", "10.00.81.84", "supported", "01.12.0000", "data", true, true],
  );
  assert.match(verified.firmware?.bootStartNote ?? "", /data-only runtime under \/data\/tinkerglass.*boot start is armed/);
  assert.deepEqual(verified.commands, ["getprop ro.product.device", "getprop ro.dji.build.version"]);
  assert.ok(!verified.commands.some((c) => /devmem|\/vendor|\/cache|runcon/.test(c)), "connection detection writes nothing");

  const byName = propsDevice({ "ro.product.device": "", "ro.product.name": "e3t_zv900", "ro.dji.build.version": "10.00.81.84" });
  await connected(byName);
  assert.equal(byName.firmware?.platform, "zv900");
  assert.equal(byName.firmware?.platformSupported, true);
  assert.deepEqual(byName.commands, ["getprop ro.product.device", "getprop ro.product.name", "getprop ro.dji.build.version"]);

  const newer = propsDevice({ "ro.product.device": "e3t_zv900", "ro.dji.build.version": "10.00.81.97" });
  await connected(newer);
  assert.deepEqual(
    [newer.firmware?.platform, newer.firmware?.version, newer.firmware?.build, newer.firmware?.status,
      newer.firmware?.platformSupported, newer.firmware?.bootStart, newer.firmware?.installLayout],
    ["zv900", "01.14.0000", "10.00.81.97", "untested", false, false, "data"],
  );
  assert.ok(!newer.commands.some((c) => /devmem|\/vendor|\/cache|runcon/.test(c)), "unknown G2 builds stay read-only");

  const unknown = propsDevice({ "ro.product.device": "e3t_zv900", "ro.dji.build.version": "10.00.99.99" });
  await connected(unknown);
  assert.equal(unknown.firmware?.platform, "zv900");
  assert.equal(unknown.firmware?.version, null);
  assert.equal(unknown.firmware?.status, "unknown");
  assert.equal(unknown.firmware?.platformSupported, false);

  const g3 = propsDevice({ "ro.product.device": "e3t_zv902", "ro.dji.build.version": "10.00.67.17" });
  await connected(g3);
  assert.deepEqual([g3.firmware?.platform, g3.firmware?.version, g3.firmware?.installLayout, g3.firmware?.platformSupported],
    ["zv902", "01.00.1600", "versioned", true]);
  assert.ok(!g3.commands.some((c) => /devmem/.test(c)));
});

test("Goggles 2 unsupported messages distinguish unknown models, builds and platforms", () => {
  for (const fw of [null, undefined]) {
    assert.equal(platformUnsupported(fw),
      "the goggles' model could not be read; this build cannot identify a supported runtime; nothing was changed on the goggles.");
  }
  const unknownBuild = g2FirmwareInfoFromBuild("10.00.81.97");
  assert.equal(platformUnsupported(unknownBuild),
    "DJI Goggles 2 build 10.00.81.97 has no verified data-only runtime or SELinux switch in this build; nothing was changed on the goggles.");
  assert.equal(platformUnsupported({ ...unknownBuild, build: null }),
    "DJI Goggles 2 has no verified data-only runtime build in this build; nothing was changed on the goggles.");
  const other = { ...firmwareInfo("01.00.1600", "zv902"), platform: "zv300" };
  assert.equal(platformUnsupported(other),
    "DJI Goggles N3 (zv300) is recognized, but this build of tinkerglass has no installer or mod runtime for it yet; " +
    "it supports DJI Goggles 3 (zv902) only. Nothing was changed on the goggles.");

  assert.throws(() => requireSupportedPlatform(unknownBuild), /DJI Goggles 2 build 10\.00\.81\.97 has no verified data-only runtime/);
  assert.throws(() => requireSupportedPlatform(null), /model could not be read/);
  assert.doesNotThrow(() => requireSupportedPlatform(g2FirmwareInfoFromBuild("10.00.81.84")));
  assert.equal(stayedEnforcing(unknownBuild), platformUnsupported(unknownBuild));
  const verified = g2FirmwareInfoFromBuild("10.00.81.84");
  assert.equal(stayedEnforcing(verified),
    "SELinux stays enforcing: Goggles 2 build 10.00.81.84 has no verified SELinux switch; " +
    "status, logs and the shell work, installing and starting the mods don't");
});

test("Goggles 2 SELinux script reads the enforcing word before writing permissive", () => {
  const cfg = g2Root.selinux.builds["10.00.81.84"];
  assert.deepEqual(cfg, { address: "0x12c85b4", width: 32, enforce: 1, permissive: 0 });
  assert.equal(g2DevmemScript(cfg),
    `B=busybox; command -v "$B" >/dev/null 2>&1 || B=/sbin/busybox; ` +
    `V=$($B devmem 0x12c85b4 32 2>/dev/null) || exit 1; ` +
    `N=$(($V)) 2>/dev/null || exit 2; [ "$N" -eq 1 ] || exit 2; ` +
    `$B devmem 0x12c85b4 32 0`);
  assert.match(g2DevmemScript(cfg), /\[ "\$N" -eq 1 \].*devmem 0x12c85b4 32 0/);
  assert.throws(() => g2DevmemScript({ ...cfg, width: 8 }), /bad Goggles 2 SELinux switch/);
  assert.throws(() => g2DevmemScript({ ...cfg, address: "12c85b4" }), /bad Goggles 2 SELinux switch/);
  assert.throws(() => g2DevmemScript({ ...cfg, address: "0x12c85b4; rm" }), /bad Goggles 2 SELinux switch/);
  assert.throws(() => g2DevmemScript({ ...cfg, enforce: 1.5 }), /bad Goggles 2 SELinux switch/);
});

/** A fake device whose shell really runs the devmem script against a fake `busybox` word file. */
function wordDevice(word: string, t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "tg-selinux-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wordFile = join(dir, "word");
  const logFile = join(dir, "log");
  // busybox devmem ADDR WIDTH: read the word; devmem ADDR WIDTH VALUE: write it, log only writes.
  writeFileSync(join(dir, "busybox"), `#!/bin/sh
if [ $# -eq 3 ]; then cat "$TG_SELINUX_WORD"; exit 0; fi
if [ $# -eq 4 ]; then echo "$2 $4" >> "$TG_SELINUX_LOG"; printf '%s' "$4" > "$TG_SELINUX_WORD"; exit 0; fi
exit 1
`, { mode: 0o755 });
  chmodSync(join(dir, "busybox"), 0o755);
  writeFileSync(wordFile, word);
  const commands: string[] = [];
  const writes = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean) : []);
  const dev: Device & { commands: string[]; writes(): string[] } = {
    label: "g2",
    commands,
    writes,
    async sh(cmd: string): Promise<ShellResult> {
      commands.push(cmd);
      if (/^getenforce/.test(cmd)) {
        const w = readFileSync(wordFile, "utf8").trim();
        return { out: `${w === "0" ? "Permissive" : "Enforcing"}\n`, code: 0 };
      }
      if (cmd.includes("devmem")) {
        const r = spawnSync("sh", ["-c", cmd], {
          encoding: "utf8",
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TG_SELINUX_WORD: wordFile, TG_SELINUX_LOG: logFile },
        });
        return { out: (r.stdout ?? "") + (r.stderr ?? ""), code: r.status ?? -1 };
      }
      return { out: "", code: 1 };
    },
    async push() { throw new Error("unexpected push"); },
    async pull() { throw new Error("unexpected pull"); },
  };
  return { dev, word: () => readFileSync(wordFile, "utf8").trim() };
}

test("g2SelinuxSwitch writes only 1 -> 0 for the verified build and never for unknown builds", async (t) => {
  const verified = g2FirmwareInfoFromBuild("10.00.81.84");

  const enforcing = wordDevice("1", t);
  assert.equal(await g2SelinuxSwitch(enforcing.dev, verified), "Permissive");
  assert.equal(enforcing.word(), "0");
  assert.deepEqual(enforcing.dev.writes(), ["0x12c85b4 0"], "one write of the verified address after the read");
  assert.ok(enforcing.dev.commands.some((c) => /devmem 0x12c85b4 32/.test(c)));
  assert.ok(!enforcing.dev.commands.some((c) => /\/vendor|\/cache|runcon/.test(c)));

  const wrongValue = wordDevice("2", t);
  assert.equal(await g2SelinuxSwitch(wrongValue.dev, verified), "Enforcing");
  assert.equal(wrongValue.word(), "2", "word untouched");
  assert.deepEqual(wrongValue.dev.writes(), [], "no devmem write when the word is not the enforcing value");

  const already = wordDevice("0", t);
  assert.equal(await g2SelinuxSwitch(already.dev, verified), "Permissive");
  assert.ok(!already.dev.commands.some((c) => c.includes("devmem")), "already permissive: only the mode is read");
  assert.deepEqual(already.dev.writes(), []);

  const unknownBuild = wordDevice("1", t);
  assert.equal(await g2SelinuxSwitch(unknownBuild.dev, g2FirmwareInfoFromBuild("10.00.81.97")), "unknown");
  assert.ok(!unknownBuild.dev.commands.some((c) => c.includes("devmem")));
  assert.deepEqual(unknownBuild.dev.writes(), []);

  const g3 = wordDevice("1", t);
  const before = g3.dev.commands.length;
  assert.equal(await g2SelinuxSwitch(g3.dev, firmwareInfo("01.00.1600", "zv902")), "unknown");
  assert.equal(g3.dev.commands.length, before, "not a Goggles 2: no shell traffic");
});

test("prepareG2Selinux returns true only when permissive afterwards and skips G3/N3", async (t) => {
  const verified = g2FirmwareInfoFromBuild("10.00.81.84");

  const enforcing = wordDevice("1", t);
  assert.equal(await prepareG2Selinux(enforcing.dev, verified), true);
  assert.equal(enforcing.word(), "0");
  assert.deepEqual(enforcing.dev.writes(), ["0x12c85b4 0"]);

  const already = wordDevice("0", t);
  assert.equal(await prepareG2Selinux(already.dev, verified), true);
  assert.ok(!already.dev.commands.some((c) => c.includes("devmem")));

  const wrongValue = wordDevice("2", t);
  assert.equal(await prepareG2Selinux(wrongValue.dev, verified), false);
  assert.equal(wrongValue.word(), "2");
  assert.deepEqual(wrongValue.dev.writes(), []);

  const unknownBuild = wordDevice("1", t);
  assert.equal(await prepareG2Selinux(unknownBuild.dev, g2FirmwareInfoFromBuild("10.00.81.97")), false);
  assert.equal(unknownBuild.dev.commands.length, 0, "unsupported G2 build: not touched");
  assert.deepEqual(unknownBuild.dev.writes(), []);

  const g3 = wordDevice("1", t);
  assert.equal(await prepareG2Selinux(g3.dev, firmwareInfo("01.00.1600", "zv902")), false);
  const n3 = wordDevice("1", t);
  assert.equal(await prepareG2Selinux(n3.dev, firmwareInfo("01.00.0900", "zv300")), false);
  assert.equal(await prepareG2Selinux(g3.dev, null), false);
  assert.deepEqual([g3.dev.commands.length, n3.dev.commands.length], [0, 0], "G3/N3 are the server's to handle");
});
