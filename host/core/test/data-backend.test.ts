// The Goggles 2 data-only backend (host/core/src/databackend.ts) through a fake control link:
// installs, Sounds default, boot start, rollback, uninstall and installed-mod reads under
// /data/tinkerglass, without any /vendor, USB-mode or RAM assumption.
import assert from "node:assert/strict";
import { test } from "node:test";
import { backendOf, requirePart } from "../src/backend.ts";
import { sha256Hex, type Bundle } from "../src/bundle.ts";
import { device, firmwareInfo, type FirmwareInfo } from "../src/contract.ts";
import { LinkGoggles } from "../src/goggles.ts";
import { Code, LinkError, ModKind, type ControlLink } from "../src/link.ts";
import { validateManifest, type Manifest } from "../src/mod/manifest.ts";
import { installedPath, readInstalledMods, readInstalledModsFrom } from "../src/mod/installed.ts";
import { makePlan } from "../src/plan.ts";
import { watchTiming } from "../src/session.ts";
import type { TgdStatus } from "../src/tgd.ts";

watchTiming.pollMs = 10;

const G2 = firmwareInfo("01.12.0000", "zv900");
const G2_BACKEND = backendOf(G2);
const enc = (s: string) => new TextEncoder().encode(s);

const emptyStatus = (): TgdStatus => ({
  ok: true, tgd: "0.5.0", installed: false,
  other_versions: [], boot_start_installed: false, boot_trigger: true, armed: false, disabled: false,
  attempts: 0, attempts_max: 2, build: { current: "10.00.81.84", installed: null },
  last_boot: null, last_crash: null, session: { running: false, info: null, health: null },
  stock_ui: "running", vendor_ro: null, ram: false, tree: null,
  usb: { enabled: false, active: false, restart: false }, battery: null,
});

function wire(s: TgdStatus) {
  return {
    tgd: s.tgd, installed: s.installed, version: s.version ?? "", dir: s.dir ?? "",
    mods: (s.mods ?? []).map((m) => ({ id: m.id, version: m.version, kind: m.kind === "core" ? ModKind.CORE : ModKind.MOD })),
    otherVersions: s.other_versions, tree: s.tree ?? "", ram: s.ram,
    bootStartInstalled: s.boot_start_installed, bootTrigger: s.boot_trigger ?? undefined,
    armed: s.armed, disabled: s.disabled, attempts: s.attempts, attemptsMax: s.attempts_max,
    usb: s.usb, build: s.build, lastBoot: s.last_boot ?? "", lastCrash: s.last_crash ?? "",
    battery: undefined, session: s.session, stockUi: s.stock_ui,
    vendorRo: s.vendor_ro ?? undefined,
  } as never;
}

/** A control link of the data-only layout; every method the backend and install flow use. */
class FakeDataLink {
  lost = null as null | Error;
  state = emptyStatus();
  files = new Map<string, string>();
  versions = new Map<string, string>();
  stages = new Map<string, Map<string, Uint8Array>>();
  commits: { stage: string; ram: boolean }[] = [];
  settles: { dir: string; installId: string; arm: boolean }[] = [];
  reverts: { dir: string; installId: string; previous: string }[] = [];
  journals: string[] = [];
  boots: number[] = [];
  configSets: { mod: string; values: Record<string, string>; apply: boolean }[] = [];
  uninstalls: boolean[] = [];
  startCalls = 0;
  reloadCalls = 0;
  usbCalls = 0;
  unhealthy = new Set<string>();
  ignoreArm = false;
  left = 0;
  failConfig = false;
  notInstalled = false;
  private uiPid = 100;
  private stageN = 0;

  async status() {
    return { tgdStatus: wire(this.state), nowMs: 1000 };
  }

  /** Read-only other-mods probe: a stock goggles tree. */
  async shellExec() {
    return {
      code: 0,
      out: [
        "@@VENDOR_ROOT", "@@VENDOR_LIB64", "@@VENDOR_LIB", "@@VENDOR_ETC_INIT",
        "@@VENDOR_DEFAULT_PROP", "@@PROP_BOOT_JSON", "@@PROP_INIT_RC", "@@KNOWN_PATHS",
        "@@GPS_STATUS", "@@CACHE_CMD", "@@PROCS", "@@END",
      ].join("\n"),
    };
  }

  async readFile(path: string, offset = 0, length = 8192) {
    const none = { exists: false, size: 0, offset: 0, data: new Uint8Array() };
    if (path.endsWith(".log") || path.endsWith(".log.1")) return none;
    const text = this.files.get(path);
    if (text === undefined) return none;
    const bytes = enc(text);
    const start = offset < 0 ? Math.max(0, bytes.length + offset) : offset;
    return { exists: true, size: bytes.length, offset: start, data: bytes.subarray(start, start + length) };
  }

  async readWhole(path: string, max = 1 << 24): Promise<Uint8Array | null> {
    const r = await this.readFile(path, 0, max);
    return r.exists ? r.data : null;
  }

  async setConfig(mod: string, values: Record<string, string>, apply: boolean) {
    this.configSets.push({ mod, values, apply });
    if (this.failConfig) throw new Error("the config writer refused");
    this.files.set(`${device.paths.config}/${mod}.conf`, Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
    return { values: Object.entries(values).map(([key, value]) => ({ key, value })), reloadNeeded: false, reloading: false };
  }

  async newStage() {
    const path = `${device.paths.tmp}/stage-${(++this.stageN).toString(16).padStart(16, "0")}`;
    this.stages.set(path, new Map());
    return path;
  }

  async writeFile(path: string, data: Uint8Array) {
    const stage = path.slice(0, path.indexOf("/", device.paths.tmp.length + 1));
    let files = this.stages.get(stage);
    if (!files) { files = new Map(); this.stages.set(stage, files); }
    files.set(path.slice(stage.length + 1), data);
  }

  async discard(stage: string) { this.stages.delete(stage); }

  async commit(stage: string, ram: boolean) {
    this.commits.push({ stage, ram });
    const index = new TextDecoder().decode(this.stages.get(stage)?.get(device.files.index) ?? new Uint8Array());
    const version = /^version (\S+)$/m.exec(index)?.[1] ?? "";
    const id = /^id (\S+)$/m.exec(index)?.[1] ?? "";
    const dir = `v${version}-${id}`;
    const previous = this.state.installed ? this.state.dir ?? "" : "";
    const mods = [...index.matchAll(/^mod (\S+) (\S+) (mod|core)$/gm)]
      .map((m) => ({ id: m[1], version: m[2], kind: m[3] as "mod" | "core" }));
    this.versions.set(dir, version);
    this.state = {
      ...this.state, installed: true, version, dir, mods, boot_start_installed: true,
      other_versions: previous ? [previous] : [], index_error: undefined,
    };
    return { committed: { dir, installId: "a".repeat(32), previous, bootStart: true }, message: `installed ${dir}`, code: Code.OK };
  }

  async journal(text: string) { this.journals.push(text); }

  async start() {
    this.startCalls++;
    this.setSession();
    return "starting the mods";
  }

  async switchVersion() {
    this.setSession();
  }

  private setSession() {
    const version = this.state.version ?? "";
    const healthy = !this.unhealthy.has(version);
    const uiPid = ++this.uiPid;
    this.state = {
      ...this.state, session: {
        running: true,
        info: {
          mode: 0, tgdPid: 1, uiPid, startedMs: 1000, healthy,
          dir: this.state.dir ?? "", tgdVersion: "0.5.0",
        },
        health: { pid: uiPid, loaded: 3, expected: 3, frames: 5, seconds: 10 },
      },
    };
  }

  async stop() {
    this.state = { ...this.state, session: { running: false, info: null, health: null } };
    return { message: "stopped", ending: false };
  }

  async settle(dir: string, installId: string, arm: boolean) {
    this.settles.push({ dir, installId, arm });
    if (!this.ignoreArm) this.state = { ...this.state, armed: arm };
    return `settled ${dir}`;
  }

  async revert(dir: string, installId: string, previous: string) {
    this.reverts.push({ dir, installId, previous });
    this.state = {
      ...this.state, installed: true, dir: previous, version: this.versions.get(previous) ?? this.state.version,
      session: { running: false, info: null, health: null },
    };
    return { rolled: { swapped: true, current: previous }, message: "rolled back", code: Code.OK };
  }

  async uninstall(purge: boolean) {
    this.uninstalls.push(purge);
    if (this.notInstalled) throw new LinkError("tinkerglass is not installed", Code.NOT_INSTALLED);
    this.state = { ...this.state, installed: false, dir: undefined, version: undefined, mods: [], session: { running: false, info: null, health: null } };
    return { message: "removed", uninstalled: { left: this.left, ram: false } };
  }

  async setBoot(mode: number) {
    this.boots.push(mode);
    const armed = mode === 1;
    this.state = { ...this.state, armed, disabled: mode === 3 };
    return { message: `boot ${mode}`, ending: false };
  }

  async reload() {
    this.reloadCalls++;
    this.setSession();
  }

  async usb() {
    this.usbCalls++;
    return { enabled: false, active: false, config: "", switching: false, message: "" };
  }
}

function goggles(link = new FakeDataLink()) {
  const g = new LinkGoggles(link as unknown as ControlLink, "adb", G2);
  return { link, g };
}

async function g2Bundle(version = "0.5.0", mods = ["sounds", "demo"]): Promise<Bundle> {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string, data: string, label: "exec" | "lib", mode: "0755" | "0644") => {
    files.set(path, enc(data));
    return { path, sha256: await sha256Hex(enc(data)), size: enc(data).length, mode, label };
  };
  const runtime = [
    await entry(device.files.tgd, `tgd ${version}`, "exec", "0755"),
    await entry(device.files.loader, "loader", "lib", "0644"),
  ];
  const modEntries = mods.map((id) => ({
    manifest: validateManifest({
      schema: 2, id, name: id, version: "1.0.0", summary: "test", default: true,
      build: { preload: { src: ["m.c"] } },
    }) as Manifest,
    files: [] as { path: string; sha256: string; size: number; mode: "0644"; label: "lib" }[],
  }));
  for (const m of modEntries) {
    const path = `mods/${m.manifest.id}/${m.manifest.id}.so`;
    const e = await entry(path, `${m.manifest.id} ${version}`, "lib", "0644");
    m.files.push(e);
  }
  return {
    source: "local", files,
    meta: { schema: 2, name: "tinkerglass", version, sdk: device.sdk, platform: "zv900", runtime: { files: runtime }, mods: modEntries },
  };
}

const baseOpts = (logs: string[], extra: object = {}) => ({
  firmware: G2, target: "vendor" as const, log: (s: string) => logs.push(s), healthTimeoutMs: 150,
  service: async () => { throw new Error("opened the dji_services channel"); }, ...extra,
});

test("a first install commits, settles and starts through the link; Sounds defaults to Off", async () => {
  const { link, g } = goggles();
  const logs: string[] = [];
  const res = await G2_BACKEND.install(g, await g2Bundle(), { mods: ["sounds"], bootStart: false }, baseOpts(logs));
  assert.equal(res.ok, true, res.error);
  assert.equal(res.plan.dir, `v0.5.0-${res.plan.id}`);
  assert.doesNotMatch(res.plan.index, /^boot_rc /m, "the data-only bundle has no boot.rc");
  assert.deepEqual(link.commits.map((c) => c.ram), [false]);
  assert.deepEqual(link.configSets, [{ mod: "sounds", values: { sound: "Off", all: "1" }, apply: false }]);
  assert.equal(link.usbCalls, 0, "the USB mode is never used");
  assert.equal(link.startCalls, 1);
  assert.equal(link.settles.length, 1);
  assert.match(link.journals[0], /^install v0\.5\.0-[0-9a-f]{8} /);
  const log = logs.join("\n");
  assert.match(log, /writing under \/data\/tinkerglass/);
  assert.doesNotMatch(log, /writing \/vendor/);
  assert.equal(res.status?.installed, true);
  assert.equal(res.status?.session.running, true);
});

test("an existing sounds.conf is left alone; without sounds no settings are written", async () => {
  const first = goggles();
  first.link.files.set(`${device.paths.config}/sounds.conf`, "sound=On\n");
  const r1 = await G2_BACKEND.install(first.g, await g2Bundle(), { mods: ["sounds"], bootStart: false }, baseOpts([]));
  assert.equal(r1.ok, true, r1.error);
  assert.deepEqual(first.link.configSets, []);
  const second = goggles();
  const r2 = await G2_BACKEND.install(second.g, await g2Bundle(), { mods: ["demo"], bootStart: false }, baseOpts([]));
  assert.equal(r2.ok, true, r2.error);
  assert.deepEqual(second.link.configSets, []);
});

test("a failed Sounds default only warns, and the install goes on", async () => {
  const { link, g } = goggles();
  link.failConfig = true;
  const logs: string[] = [];
  const res = await G2_BACKEND.install(g, await g2Bundle(), { mods: ["sounds"], bootStart: false }, baseOpts(logs));
  assert.equal(res.ok, true, res.error);
  assert.equal(link.configSets.length, 1);
  assert.match(logs.join("\n"), /warning: could not default Sounds to Off: the config writer refused/);
});

test("a RAM install is refused before anything is uploaded", async () => {
  const { link, g } = goggles();
  assert.throws(() => requirePart(G2, "ram", "a temporary install"), /a temporary install is not available on the DJI Goggles 2/);
  await assert.rejects(G2_BACKEND.install(g, await g2Bundle(), { mods: [], bootStart: false }, baseOpts([], { target: "ram" })),
    /a RAM install is not supported on the DJI Goggles 2 data-only runtime; install persistently under \/data\/tinkerglass/);
  assert.equal(link.stages.size, 0);
  assert.deepEqual([link.commits.length, link.startCalls, link.usbCalls], [0, 0, 0]);
});

test("boot start is confirmed after settle; an unconfirmed arm is reported", async () => {
  const refused = goggles();
  refused.link.ignoreArm = true;
  const r1 = await G2_BACKEND.install(refused.g, await g2Bundle(), { mods: [], bootStart: true }, baseOpts([]));
  assert.equal(r1.ok, false);
  assert.equal(r1.rolledBack, false);
  assert.match(r1.error ?? "", /started healthy but was not settled: requested boot setting not confirmed/);
  assert.deepEqual(refused.link.settles.map((s) => s.arm), [true]);
  const ok = goggles();
  const logs: string[] = [];
  const r2 = await G2_BACKEND.install(ok.g, await g2Bundle(), { mods: [], bootStart: true }, baseOpts(logs));
  assert.equal(r2.ok, true, r2.error);
  assert.equal(r2.status?.armed, true);
  assert.match(logs.join("\n"), /boot start armed/);
});

test("an unhealthy update reverts to the previous version and starts it again", async () => {
  const { link, g } = goggles();
  const first = await G2_BACKEND.install(g, await g2Bundle("0.5.0"), { mods: [], bootStart: false }, baseOpts([]));
  assert.equal(first.ok, true, first.error);
  link.unhealthy.add("0.6.0");
  const res = await G2_BACKEND.install(g, await g2Bundle("0.6.0"), { mods: [], bootStart: false }, baseOpts([]));
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.match(res.error ?? "", /did not become healthy/);
  assert.equal(link.reverts.length, 1);
  assert.equal(link.reverts[0].previous, first.plan.dir);
  assert.equal(res.status?.dir, first.plan.dir);
  assert.equal(link.startCalls, 2, "started once on the install and once after the rollback");
});

test("start, reload and boot modes delegate to the link; a firmware without boot start refuses on", async () => {
  const { link, g } = goggles();
  link.state = { ...emptyStatus(), installed: true, version: "0.5.0", dir: "v0.5.0-12345678", mods: [], boot_start_installed: true };
  const logs: string[] = [];
  const r1 = await G2_BACKEND.reload(g, { log: (s: string) => logs.push(s) });
  assert.equal(r1.ok, true);
  assert.equal(link.startCalls, 1, "a stopped session is started");
  const r2 = await G2_BACKEND.reload(g, { log: (s: string) => logs.push(s) });
  assert.equal(r2.ok, true);
  assert.equal(link.reloadCalls, 1, "a running session is reloaded");
  const s = await G2_BACKEND.start(g, { log: (s: string) => logs.push(s) });
  assert.equal(s.ok, true);
  assert.equal(link.startCalls, 2);
  const o = { log: (s: string) => logs.push(s) };
  await G2_BACKEND.setBootMode(g, "on", o);
  await G2_BACKEND.setBootMode(g, "off", o);
  await G2_BACKEND.setBootMode(g, "never", o);
  assert.deepEqual(link.boots, [1, 2, 3]);
  const noBoot: FirmwareInfo = { ...G2, bootStart: false, bootStartNote: "no trigger here" };
  await assert.rejects(backendOf(noBoot).setBootMode(g, "on", o), /start at power-on is not possible on firmware 01\.12\.0000: no trigger here/);
  await backendOf(noBoot).setBootMode(g, "off", o);
});

test("uninstall asks the link, keeps /data/tinkerglass and handles left versions and nothing installed", async () => {
  const { link, g } = goggles();
  const logs: string[] = [];
  const o = { log: (s: string) => logs.push(s), service: async () => { throw new Error("opened the service channel"); } };
  link.left = 2;
  const kept = await G2_BACKEND.uninstall(g, false, o);
  assert.equal(kept.left, 2);
  assert.deepEqual(link.uninstalls, [false]);
  const log = logs.join("\n");
  assert.match(log, /removing versions under \/data\/tinkerglass/);
  assert.match(log, /stay under \/data\/tinkerglass/);
  assert.doesNotMatch(log, /stay on \/vendor|this writes \/vendor/);
  link.left = 0;
  const purged = await G2_BACKEND.uninstall(g, true, o);
  assert.equal(purged.left, 0);
  assert.deepEqual(link.uninstalls, [false, true]);
  assert.match(logs.at(-1) ?? "", /removed; the stock UI is running/);
  link.notInstalled = true;
  const none = await G2_BACKEND.uninstall(g, false, o);
  assert.equal(none.left, null);
  assert.match(logs.at(-1) ?? "", /nothing installed/);
});

test("installed mods are read under /data/tinkerglass on the data layout", async () => {
  const bundle = await g2Bundle("0.5.0", ["sounds"]);
  const plan = await makePlan(bundle, { mods: ["sounds"], bootStart: false }, G2.version, G2.platform);
  const root = `${device.paths.data_root}/${plan.dir}`;
  const disk = new Map<string, Uint8Array>();
  for (const f of plan.files) disk.set(`${root}/${f.path}`, f.data);
  disk.set(`${root}/${device.files.index}`, enc(plan.index));
  const status: TgdStatus = {
    ...emptyStatus(), installed: true, version: plan.version, dir: plan.dir,
    mods: plan.mods.map((m) => ({ id: m.manifest.id, version: m.manifest.version, kind: m.manifest.id.startsWith("core.") ? "core" as const : "mod" as const })),
  };
  const snapshot = await readInstalledModsFrom(async () => status, async (path, limit) => {
    const bytes = disk.get(path);
    if (!bytes) throw new Error(`missing ${path}`);
    assert.ok(bytes.length <= limit);
    return new TextDecoder().decode(bytes);
  }, device.paths.data_root);
  assert.ok(snapshot);
  assert.equal(snapshot.rootBase, "/data/tinkerglass");
  assert.equal(snapshot.mods.find((m) => m.id === "sounds")?.version, "1.0.0");
  assert.equal(installedPath(snapshot, "mods/sounds/sounds.so"), `${root}/mods/sounds/sounds.so`);
  assert.equal(installedPath(snapshot, "mods/sounds/panel/index.html"), `${root}/mods/sounds/panel/index.html`);

  // readInstalledMods takes the root from the firmware, or from the link's firmware
  const g = {
    status: async () => status,
    link: { async readWhole(path: string, limit: number) { return disk.get(path)?.subarray(0, limit) ?? null; } },
  } as unknown as LinkGoggles;
  const read = await readInstalledMods(g, G2);
  assert.equal(read?.rootBase, "/data/tinkerglass");
  assert.equal(read?.dir, plan.dir);
  (g as unknown as { firmware?: FirmwareInfo }).firmware = G2;
  const fallback = await readInstalledMods(g);
  assert.equal(fallback?.rootBase, "/data/tinkerglass");
});
