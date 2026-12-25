// The border between the backends and everything else: hosts ask a backend, never the layout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../../leftovers.ts";
import { backendOf, requirePart } from "../src/backend.ts";
import { device, firmwareInfo, g2FirmwareInfoFromBuild } from "../src/contract.ts";
import type { LinkGoggles } from "../src/goggles.ts";

const HOST = resolve(fileURLToPath(import.meta.url), "../../..");
const sources = ["core/src", "cli/src", "web/src"].flatMap((dir) =>
  readdirSync(join(HOST, dir), { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(ts|svelte)$/.test(f) && !/(^|\/)gen\//.test(f))
    .map((f) => ({ path: relative(HOST, join(HOST, dir, f)), text: readFileSync(join(HOST, dir, f), "utf8") })));
/** The names a file imports as values (not types) from a core module. */
const imports = (text: string, module: string): string[] =>
  [...text.matchAll(/^\s*import (type )?\{([^}]*)\} from "([^"]+)"/gm)]
    .filter((m) => !m[1] && m[3].endsWith(`/${module}.ts`))
    .flatMap((m) => m[2].split(",").map((n) => n.trim()).filter((n) => n && !n.startsWith("type ")).map((n) => n.split(" as ")[0]));

test("only the backends and the flat layout's own modules look at the layout", () => {
  const allowed = ["backend", "contract", "databackend", "flat", "flatinstall", "flatsession", "selinux", "vendorpush", "mod/compat"].map((m) => `core/src/${m}.ts`);
  const found = sources.filter((s) => /installLayout|vendor_flat/.test(s.text)).map((s) => s.path);
  assert.deepEqual(found.filter((p) => !allowed.includes(p)), [], "ask backendOf(firmware) instead: an operation, or whether it has the part");
});

test("hosts reach the layout-dependent operations through a backend only", () => {
  // what a layout without the part never reaches (requirePart, `backend.usbMode`), or is no operation
  const free = ["BOOT_MODES", "canSwitch", "enterUsbMode", "maybeEnterUsbMode", "usbSwitchWanted"];
  for (const { path, text } of sources) {
    if (path === "core/src/backend.ts") continue;
    if (path !== "core/src/flatbackend.ts" && path !== "core/src/databackend.ts")   // a backend itself: it shares what the server does on both
      assert.deepEqual(imports(text, "install").filter((n) => !free.includes(n)), [], `${path} imports from install.ts`);
    if (!path.startsWith("core/src/flat"))
      assert.deepEqual([...imports(text, "flatbackend"), ...imports(text, "flatinstall"), ...imports(text, "flatsession")], [], path);
    if (path.startsWith("core/")) continue;
    assert.doesNotMatch(text, /\.link\.(start|setBoot|commit|settle|revert|uninstall)\(/, `${path}: ask a backend`);
  }
});

test("the firmware picks the backend; unknown firmware gets the versioned one", () => {
  const g3 = backendOf(firmwareInfo("01.00.1600", "zv902")), n3 = backendOf(firmwareInfo("01.00.0900", "zv300"));
  const g2 = backendOf(g2FirmwareInfoFromBuild("10.00.81.84"));
  assert.notEqual(g3.ram, n3.ram);
  assert.notEqual(g3.ram, g2.ram);
  assert.deepEqual([g3.ownPaths, n3.ownPaths], [["/vendor/tinkerglass", "/data/tinkerglass"], ["/vendor/tg_*", "/data/tinkerglass"]]);
  assert.deepEqual(g2.ownPaths, [device.paths.data_root]);
  assert.equal(backendOf(null), g3);
  assert.equal(backendOf(firmwareInfo(null, "zv902")), g3);
  assert.equal(backendOf(firmwareInfo(null, "zv300")).ram, n3.ram, "an unknown N3 firmware is still an N3");
  assert.equal(backendOf(firmwareInfo(null, "zv900")).kind, "data", "a G2 is data-only even before its build is known");
  assert.deepEqual([g2.kind, g2.currentDir, g2.ram, g2.usbMode, g2.rollback], ["data", device.paths.data_current, false, false, true]);
  assert.deepEqual([backendOf(firmwareInfo("01.00.1600", "zv902")).kind, backendOf(firmwareInfo("01.00.1600", "zv902")).currentDir],
    ["versioned", device.paths.current]);
  assert.deepEqual([backendOf(firmwareInfo("01.00.0900", "zv300")).kind, backendOf(firmwareInfo("01.00.0900", "zv300")).currentDir],
    ["flat", device.paths.data_current]);
});

test("the optional parts: what each layout has, and an error that names the goggles", () => {
  const parts = (platform: string) => { const b = backendOf(firmwareInfo(null, platform)); return [b.ram, b.usbMode, b.rollback]; };
  assert.deepEqual(parts("zv902"), [true, true, true]);
  assert.deepEqual(parts("zv300"), [false, false, false]);
  assert.deepEqual(parts("zv900"), [false, false, true]);
  assert.throws(() => requirePart(firmwareInfo("01.00.0900", "zv300"), "usbMode", "the tinkerglass USB mode"), /^Error: the tinkerglass USB mode is not available on the DJI Goggles N3$/);
  assert.throws(() => requirePart(g2FirmwareInfoFromBuild("10.00.81.84"), "ram", "a temporary install"), /^Error: a temporary install is not available on the DJI Goggles 2$/);
  assert.throws(() => requirePart(g2FirmwareInfoFromBuild("10.00.81.84"), "usbMode", "the tinkerglass USB mode"), /^Error: the tinkerglass USB mode is not available on the DJI Goggles 2$/);
  requirePart(g2FirmwareInfoFromBuild("10.00.81.84"), "rollback", "tg rollback");
  requirePart(null, "rollback", "a rollback");
});

test("the Goggles 3 backend never opens the service channel", async () => {
  let asked = "";
  const status = { installed: false, session: { running: false } };
  const g = { via: "adb", status: async () => status, link: { lost: null, async uninstall() { asked += "uninstall "; return { message: "removed", uninstalled: { left: 0 } }; }, async setBoot() { asked += "boot"; return { message: "off" }; } } } as unknown as LinkGoggles;
  const o = { log: () => {}, service: async () => { throw new Error("opened the service channel"); } };
  const g3 = backendOf(firmwareInfo("01.00.1600", "zv902"));
  await g3.uninstall(g, false, o);
  await g3.setBootMode(g, "off", o);
  assert.equal(asked, "uninstall boot");
});

test("the Goggles 2 backend never opens the service channel and names the data root in its logs", async () => {
  const logs: string[] = [];
  let asked = "";
  const status = { installed: false, session: { running: false } };
  const g = { via: "adb", status: async () => status, link: {
    async uninstall(purge: boolean) { asked += `uninstall ${purge} `; return { message: "removed", uninstalled: { left: 2, ram: false } }; },
    async setBoot(mode: number) { asked += `boot ${mode}`; return { message: "off", ending: false }; },
    async usb() { throw new Error("the USB mode was called"); },
  } } as unknown as LinkGoggles;
  const o = { log: (s: string) => logs.push(s), service: async () => { throw new Error("opened the service channel"); } };
  const g2 = backendOf(g2FirmwareInfoFromBuild("10.00.81.84"));
  const u = await g2.uninstall(g, true, o);
  assert.equal(u.left, 2);
  await g2.setBootMode(g, "off", o);
  assert.equal(asked, "uninstall true boot 2");
  assert.match(logs.join("\n"), /under \/data\/tinkerglass/);
  assert.doesNotMatch(logs.join("\n"), /stay on \/vendor|writes \/vendor/);
});
