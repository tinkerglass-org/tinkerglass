// The border between the backends and everything else: hosts ask a backend, never the layout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../../leftovers.ts";
import { backendOf, requirePart } from "../src/backend.ts";
import { setBootMode, uninstall } from "../src/install.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import type { Bundle } from "../src/bundle.ts";
import { fromLink } from "../src/tgd.ts";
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
  const allowed = ["backend", "contract", "flat", "flatinstall", "flatsession", "selinux", "vendorpush"].map((m) => `core/src/${m}.ts`);
  const found = sources.filter((s) => /installLayout|vendor_flat/.test(s.text)).map((s) => s.path);
  assert.deepEqual(found.filter((p) => !allowed.includes(p)), [], "ask backendOf(firmware) instead: an operation, or whether it has the part");
});

test("hosts reach the layout-dependent operations through a backend only", () => {
  // what a layout without the part never reaches (requirePart, `backend.usbMode`), or is no operation
  const free = ["BOOT_MODES", "canSwitch", "enterUsbMode", "maybeEnterUsbMode", "usbSwitchWanted"];
  for (const { path, text } of sources) {
    if (path === "core/src/backend.ts") continue;
    if (path !== "core/src/flatbackend.ts")   // a backend itself: it shares what the server does on both
      assert.deepEqual(imports(text, "install").filter((n) => !free.includes(n)), [], `${path} imports from install.ts`);
    if (!path.startsWith("core/src/flat"))
      assert.deepEqual([...imports(text, "flatbackend"), ...imports(text, "flatinstall"), ...imports(text, "flatsession")], [], path);
    if (path.startsWith("core/")) continue;
    assert.doesNotMatch(text, /\.link\.(start|setBoot|commit|settle|revert|uninstall)\(/, `${path}: ask a backend`);
  }
});

test("a host asks for the rollback part before it asks the goggles to roll back", () => {
  // the one change a host requests itself rather than through a backend (RAM-only goggles have none)
  for (const { path, text } of sources.filter((s) => !s.path.startsWith("core/") && s.text.includes(".link.rollback("))) {
    const at = text.indexOf(".link.rollback(");
    assert.match(text.slice(Math.max(0, at - 400), at), /requirePart\(.*, "rollback",/, path);
  }
});

test("the firmware picks the backend; unknown firmware gets the versioned one", () => {
  const g3 = backendOf(firmwareInfo("01.00.1600", "zv902")), n3 = backendOf(firmwareInfo("01.00.0900", "zv300"));
  assert.notEqual(g3.ram, n3.ram);
  assert.deepEqual([g3.ownPaths, n3.ownPaths], [["/vendor/tinkerglass", "/data/tinkerglass"], ["/vendor/tg_*", "/data/tinkerglass"]]);
  assert.equal(backendOf(null), g3);
  assert.equal(backendOf(firmwareInfo(null, "zv902")), g3);
  assert.equal(backendOf(firmwareInfo(null, "zv300")).ram, n3.ram, "an unknown N3 firmware is still an N3");
});

test("the optional parts: what each layout has, and an error that names the goggles", () => {
  const parts = (platform: string) => { const b = backendOf(firmwareInfo(null, platform)); return [b.ram, b.usbMode, b.rollback, b.persistent]; };
  assert.deepEqual(parts("zv902"), [true, true, true, true]);
  assert.deepEqual(parts("zv300"), [false, false, false, true]);
  assert.throws(() => requirePart(firmwareInfo("01.00.0900", "zv300"), "usbMode", "the tinkerglass USB mode"), /^Error: the tinkerglass USB mode is not available on the DJI Goggles N3$/);
  requirePart(null, "rollback", "a rollback");
});

test("the O4's contract values set its parts: versioned, RAM sessions only, no tinkerglass USB mode", () => {
  const o4 = backendOf(firmwareInfo("01.00.0400", "za530"));
  assert.deepEqual([o4.ram, o4.usbMode, o4.rollback, o4.persistent], [true, false, false, false]);
  assert.throws(() => requirePart(firmwareInfo("01.00.0400", "za530"), "usbMode", "the tinkerglass USB mode"), /not available on the DJI O4 Air Unit$/);
  assert.throws(() => requirePart(firmwareInfo("01.00.0400", "za530"), "persistent", "a persistent install"), /^Error: a persistent install is not available on the DJI O4 Air Unit$/);
  assert.throws(() => requirePart(firmwareInfo(null, "za530"), "rollback", "tg rollback"), /not available on the DJI O4 Air Unit$/);
  for (const fw of [null, firmwareInfo("01.00.1600", "zv902"), firmwareInfo("01.00.0900", "zv300")]) requirePart(fw, "persistent", "a persistent install");
});

/** Goggles that record every property a backend touches: the refusals below touch none. */
function untouched() {
  const touched: string[] = [];
  const trap = (path: string): unknown => new Proxy(() => {}, {
    get: (_t, k) => { if (k === "then") return undefined; touched.push(`${path}.${String(k)}`); return trap(`${path}.${String(k)}`); },
    apply: () => { touched.push(`${path}()`); return Promise.resolve(); },
  });
  return { g: trap("g") as LinkGoggles, touched };
}

const bundleFor = (platform: string): Bundle => ({ source: "local", files: new Map(),
  meta: { schema: 2, name: "tinkerglass", version: "1.0.0", sdk: device.sdk, platform, runtime: { files: [] }, mods: [] } });

test("the O4 refuses a persistent install, uninstall and boot start before it touches the unit", async () => {
  for (const fw of [firmwareInfo("01.00.0400", "za530"), firmwareInfo(null, "za530")]) {
    const o4 = backendOf(fw), { g, touched } = untouched();
    const o = { log: () => {}, service: async () => { throw new Error("opened the service channel"); } };
    await assert.rejects(o4.install(g, bundleFor("za530"), { mods: [], bootStart: true }, { ...o, firmware: fw, target: "vendor" }),
      /^Error: a persistent install is not available on the DJI O4 Air Unit$/);
    await assert.rejects(o4.uninstall(g, false, o), /^Error: an uninstall is not available on the DJI O4 Air Unit$/);
    await assert.rejects(o4.uninstall(g, true, o), /not available on the DJI O4 Air Unit$/);
    for (const mode of ["on", "off", "never"] as const)
      await assert.rejects(o4.setBootMode(g, mode, o), /^Error: start at power-on is not available on the DJI O4 Air Unit$/);
    assert.deepEqual(touched, [], String(fw.version));
  }
});

test("the O4's RAM install goes on to the versioned install; the Goggles 3's persistent one is unchanged", async () => {
  // a bundle for other goggles stops in the versioned install's first check: past the O4's refusal
  const o = { log: () => {}, service: async () => { throw new Error("opened the service channel"); } };
  const o4 = firmwareInfo("01.00.0400", "za530");
  await assert.rejects(backendOf(o4).install(untouched().g, bundleFor("zv902"), { mods: [], bootStart: false }, { ...o, firmware: o4, target: "ram" }),
    /this tinkerglass build is for/);
  const g3 = firmwareInfo("01.00.1600", "zv902");
  assert.equal(backendOf(g3).install, backendOf(null).install);
  await assert.rejects(backendOf(g3).install(untouched().g, bundleFor("za530"), { mods: [], bootStart: false }, { ...o, firmware: g3, target: "vendor" }),
    /this tinkerglass build is for/);
});

/** Goggles whose running session has no UI pid; a reload rewrites its start time (as tgd does). */
function noUiSession() {
  let started = 1000, starts = 0, reloads = 0;
  const raw = () => ({ tgd: "", installed: false, mods: [], otherVersions: [], session: { running: true, info: { uiPid: 0, startedMs: started, healthy: true }, health: null } });
  const g = {
    via: "adb", log: async () => "",
    status: async () => fromLink(raw() as never),
    link: {
      lost: null,
      status: async () => ({ tgdStatus: raw(), nowMs: 0 }),
      async reload() { reloads++; started += 1000; },
      async start() { starts++; return "started"; },
      async stop() { return "stopped"; },
    },
  } as unknown as LinkGoggles;
  return { g, counts: () => ({ starts, reloads }) };
}

test("a reload follows the platform's headless value, not a missing UI pid", async () => {
  const o4 = noUiSession();
  const r = await backendOf(firmwareInfo("01.00.0400", "za530")).reload(o4.g, { log: () => {} });
  assert.equal(r.ok, true, "the new start time counts as the reload");
  assert.deepEqual(o4.counts(), { starts: 0, reloads: 1 });
  // Goggles 3: a running session without a UI pid is started, as before
  const g3 = noUiSession();
  await backendOf(firmwareInfo("01.00.1600", "zv902")).reload(g3.g, { log: () => {}, healthTimeoutMs: 1 }).catch(() => {});
  assert.equal(g3.counts().reloads, 0, "no reload on a non-headless platform");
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

test("a RAM try's refusal of boot start and the uninstall's last line name the device from the contract", async () => {
  const ramTry = { via: "adb", status: async () => ({ ram: true }), link: { lost: null } } as unknown as LinkGoggles;
  await assert.rejects(setBootMode(ramTry, "on"),
    /^Error: a temporary install is running: end it first \(restart the goggles, or tg dev push --undo\), then turn start at power-on on$/);
  await assert.rejects(setBootMode(ramTry, "on", undefined, firmwareInfo("01.00.0400", "za530")), /end it first \(restart the unit, or tg dev push --undo\)/);
  const g = { via: "adb", status: async () => ({ installed: false, session: { running: false } }),
    link: { lost: null, async uninstall() { return { message: "removed with config and data", uninstalled: { left: 0 } }; } } } as unknown as LinkGoggles;
  for (const [fw, last] of [[firmwareInfo("01.00.1600", "zv902"), "removed with config and data; the stock UI is running"],
    [firmwareInfo("01.00.0400", "za530"), "removed with config and data"]] as const) {
    const lines: string[] = [];
    await uninstall(g, true, { log: (l) => lines.push(l), firmware: fw });
    assert.equal(lines.at(-1), last, fw.platform);
  }
});
