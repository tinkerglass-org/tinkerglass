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
import { BootMode as LinkBootMode } from "../src/link.ts";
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

test("the O4's contract values set its parts: versioned, persistent as an opt-in, no tinkerglass USB mode", () => {
  const o4 = backendOf(firmwareInfo("01.00.0400", "za530"));
  assert.deepEqual([o4.ram, o4.usbMode, o4.rollback, o4.persistent], [true, false, true, true]);
  assert.throws(() => requirePart(firmwareInfo("01.00.0400", "za530"), "usbMode", "the tinkerglass USB mode"), /not available on the DJI O4 Air Unit$/);
  for (const fw of [null, firmwareInfo("01.00.1600", "zv902"), firmwareInfo("01.00.0900", "zv300"), firmwareInfo("01.00.0400", "za530")])
    requirePart(fw, "persistent", "a persistent install");
  // the opt-in: an install never arms start at power-on there (tg boot on does)
  assert.equal(firmwareInfo("01.00.0400", "za530").bootStart, false);
  assert.deepEqual([firmwareInfo("01.00.0400", "za530").bootAttemptsSafe, firmwareInfo("01.00.0400", "za530").bootAttemptsMax], [3, 5]);
  assert.deepEqual([firmwareInfo("01.00.1600", "zv902").bootAttemptsSafe, firmwareInfo("01.00.1600", "zv902").bootAttemptsMax], [2, 2]);
});

/** A platform whose contract says persistent_install false (none does today): RAM sessions only. */
const ramOnlyFw = (version: string | null) => ({ ...firmwareInfo(version, "za530"), persistentInstall: false });

test("persistent_install false drops the persistent parts and names the unit", () => {
  const b = backendOf(ramOnlyFw("01.00.0400"));
  assert.deepEqual([b.ram, b.usbMode, b.rollback, b.persistent], [true, false, false, false]);
  assert.throws(() => requirePart(ramOnlyFw("01.00.0400"), "persistent", "a persistent install"), /^Error: a persistent install is not available on the DJI O4 Air Unit$/);
  assert.throws(() => requirePart(ramOnlyFw(null), "rollback", "tg rollback"), /not available on the DJI O4 Air Unit$/);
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

test("a RAM-only platform refuses a persistent install, uninstall and boot start before it touches the unit", async () => {
  for (const fw of [ramOnlyFw("01.00.0400"), ramOnlyFw(null)]) {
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

test("the O4 keeps uninstall and start at power-on on, off and never (the kill switch) available", async () => {
  const fw = firmwareInfo("01.00.0400", "za530"), o4 = backendOf(fw);
  const modes: number[] = [];
  const g = { status: async () => null, link: { setBoot: async (m: number) => { modes.push(m); return { message: "ok" }; } } } as unknown as LinkGoggles;
  for (const mode of ["on", "off", "never"] as const) assert.equal(await o4.setBootMode(g, mode, {}), "ok");
  assert.deepEqual(modes, [LinkBootMode.ON, LinkBootMode.OFF, LinkBootMode.NEVER]);
  const { g: u, touched } = untouched();
  await o4.uninstall(u, false, { log: () => {} }).catch(() => {});
  assert.notDeepEqual(touched, [], "the uninstall went on to the unit");
});

test("the O4 refuses to arm while its boot stanza is missing or unreadable; off and never still go through", async () => {
  const fw = firmwareInfo("01.00.0400", "za530"), o4 = backendOf(fw);
  assert.equal(fw.bootStanza, "/vendor/etc/init/init.e3t.usb.rc");
  const goggles = (trigger: boolean | null) => {
    const modes: number[] = [];
    const g = { status: async () => ({ ram: false, boot_trigger: trigger }), link: { setBoot: async (m: number) => { modes.push(m); return { message: "ok" }; } } } as unknown as LinkGoggles;
    return { g, modes };
  };
  const missing = goggles(false);
  await assert.rejects(o4.setBootMode(missing.g, "on", {}), /init stanza that runs tgd boot .*init\.e3t\.usb\.rc is missing or has no stanza that runs tgd boot .*openO4/);
  for (const mode of ["off", "never"] as const) assert.equal(await o4.setBootMode(missing.g, mode, {}), "ok");
  assert.deepEqual(missing.modes, [LinkBootMode.OFF, LinkBootMode.NEVER], "no arm request reached the unit");
  // tgd status says "not readable" (a SELinux denial in the session domain): told apart, also refused
  const unreadable = goggles(null);
  await assert.rejects(o4.setBootMode(unreadable.g, "on", {}), /init\.e3t\.usb\.rc cannot be read in the session domain/);
  assert.equal(await o4.setBootMode(unreadable.g, "off", {}), "ok");
  assert.deepEqual(unreadable.modes, [LinkBootMode.OFF]);
  const present = goggles(true);
  assert.equal(await o4.setBootMode(present.g, "on", {}), "ok");
  assert.deepEqual(present.modes, [LinkBootMode.ON]);
  // the Goggles 3 plant their trigger when armed: a missing one is no reason to refuse there
  const g3 = goggles(false);
  assert.equal(firmwareInfo("01.00.1600", "zv902").bootStanza, null);
  assert.equal(await backendOf(firmwareInfo("01.00.1600", "zv902")).setBootMode(g3.g, "on", {}), "ok");
});

test("the O4's RAM and persistent installs go on to the versioned install, as the Goggles 3's", async () => {
  // a bundle for other goggles stops in the versioned install's first check: past any refusal
  const o = { log: () => {}, service: async () => { throw new Error("opened the service channel"); } };
  const o4 = firmwareInfo("01.00.0400", "za530");
  for (const target of ["ram", "vendor"] as const)
    await assert.rejects(backendOf(o4).install(untouched().g, bundleFor("zv902"), { mods: [], bootStart: false }, { ...o, firmware: o4, target }),
      /this tinkerglass build is for/, target);
  await assert.rejects(backendOf(ramOnlyFw("01.00.0400")).install(untouched().g, bundleFor("zv902"), { mods: [], bootStart: false }, { ...o, firmware: ramOnlyFw("01.00.0400"), target: "ram" }),
    /this tinkerglass build is for/, "a RAM-only platform still takes a RAM install");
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
