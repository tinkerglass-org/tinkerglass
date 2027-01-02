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
  other_versions: [], boot_start_installed: false, boot_trigger: false, armed: false, disabled: false,
  attempts: 0, attempts_max: 2, build: { current: "10.00.81.84", installed: null },
  last_boot: null, last_crash: null, session: { running: false, info: null, health: null },
  stock_ui: "running", vendor_ro: null, tree: null,
  usb: { enabled: false, active: false, restart: false }, battery: null,
});

function wire(s: TgdStatus) {
  return {
    tgd: s.tgd, installed: s.installed, version: s.version ?? "", dir: s.dir ?? "",
    mods: (s.mods ?? []).map((m) => ({ id: m.id, version: m.version, kind: m.kind === "core" ? ModKind.CORE : ModKind.MOD })),
    otherVersions: s.other_versions, tree: s.tree ?? "",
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
  commits: string[] = [];
  settles: { dir: string; installId: string; arm: boolean }[] = [];
  reverts: { dir: string; installId: string; previous: string }[] = [];
  journals: string[] = [];
  boots: number[] = [];
  configSets: { mod: string; values: Record<string, string>; apply: boolean }[] = [];
  uninstalls: boolean[] = [];
  startCalls = 0;
  stopCalls = 0;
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

  async commit(stage: string, _progress?: unknown) {
    this.commits.push(stage);
    const index = new TextDecoder().decode(this.stages.get(stage)?.get(device.files.index) ?? new Uint8Array());
    const version = /^version (\S+)$/m.exec(index)?.[1] ?? "";
    const id = /^id (\S+)$/m.exec(index)?.[1] ?? "";
    const dir = `v${version}-${id}`;
    const previous = this.state.installed ? this.state.dir ?? "" : "";
    const mods = [...index.matchAll(/^mod (\S+) (\S+) (mod|core)$/gm)]
      .map((m) => ({ id: m[1], version: m[2], kind: m[3] as "mod" | "core" }));
    this.versions.set(dir, version);
    this.state = {
      ...this.state, installed: true, version, dir, mods, boot_start_installed: false,
      other_versions: previous ? [previous] : [], index_error: undefined,
    };
    return { committed: { dir, installId: "a".repeat(32), previous, bootStart: false }, message: `installed ${dir}`, code: Code.OK };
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
    this.stopCalls++;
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
    return { message: "removed", uninstalled: { left: this.left } };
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
    await entry(device.files.tgd, `tgd ${version}\0${device.paths.data_current}\0`, "exec", "0755"),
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
  assert.equal(link.commits.length, 1);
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

test("G2 01.12 also settles with manual start even when the caller requests boot start", async () => {
  const { link, g } = goggles();
  const result = await G2_BACKEND.install(g, await g2Bundle(), { mods: [], bootStart: true }, baseOpts([]));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.plan.bootStart, false);
  assert.deepEqual(link.settles.map(s => s.arm), [false]);
  assert.equal(result.status?.armed, false);
  assert.deepEqual(link.boots, []);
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

test("start, reload, stop and boot modes delegate to the link; a firmware without boot start refuses on", async () => {
  const { link, g } = goggles();
  link.state = { ...emptyStatus(), installed: true, version: "0.5.0", dir: "v0.5.0-12345678", mods: [], boot_start_installed: false };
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
  assert.equal(link.state.session.running, true);
  assert.equal(await G2_BACKEND.stop(g, o), "stopped");
  assert.equal(link.state.session.running, false);
  assert.equal(link.startCalls, 2);
  await assert.rejects(G2_BACKEND.setBootMode(g, "on", o), /Manual launch only/);
  await G2_BACKEND.setBootMode(g, "off", o);
  assert.deepEqual(link.boots, [2]);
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


test("a G2 bundle with the other models’ current path cannot start an upload", async () => {
  const { g, link } = goggles();
  const b = await g2Bundle();
  const data = enc(`tgd\0${device.paths.current}\0`);
  b.files.set(device.files.tgd, data);
  const entry = b.meta.runtime.files.find(e => e.path === device.files.tgd)!;
  entry.size = data.length;
  entry.sha256 = await sha256Hex(data);
  await assert.rejects(G2_BACKEND.install(g, b, { mods: ["demo"], bootStart: false }, baseOpts([])), /supervisor/);
  assert.equal(link.stages.size, 0);
  assert.equal(link.commits.length, 0);
  assert.equal(link.boots.length, 0);
  assert.equal(link.startCalls, 0);
});

const manual = firmwareInfo("01.15.0000", "zv900");
function manualFixture() {
  const link = new FakeDataLink();
  link.state = { ...emptyStatus(), build: { current: manual.build + "|display", installed: null }, boot_trigger: false };
  const g = new LinkGoggles(link as unknown as ControlLink, "adb", manual);
  const backend = backendOf(manual);
  const run = async (version = "0.5.0") => backend.install(g, await g2Bundle(version),
    { mods: ["demo"], bootStart: true }, baseOpts([], { firmware: manual }));
  return { link, run, backend, g };
}

test("G2 01.15 retains the installed version across a new client session with boot start off", async () => {
  const { link, run, backend, g } = manualFixture();
  assert.equal(manual.bootStart, false);
  await assert.rejects(backend.setBootMode(g, "on", { log() {} }), /Manual launch only/);
  const result = await run();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.plan.bootStart, false);
  assert.deepEqual(link.boots, []);
  assert.deepEqual(link.settles.map(s => s.arm), [false]);
  await link.stop();
  const after = await new LinkGoggles(link as unknown as ControlLink, "adb", manual).status();
  assert.equal(after?.dir, result.plan.dir);
  assert.equal(after?.armed, false);
  assert.equal(after?.session.running, false);
  assert.equal(after?.boot_trigger, false);
  const cold = new LinkGoggles(link as unknown as ControlLink, "adb", manual);
  const start = await backend.reload(cold, { log() {} });
  assert.equal(start.ok, true);
  assert.equal(start.status?.session.info?.dir, result.plan.dir);
  assert.equal(link.commits.length, 1, "a manual restart does not reinstall");
  assert.deepEqual(link.boots, []);
});

test("manual restart checks the G2 build and boot state before disturbing a working session", async () => {
  const { link, run, g, backend } = manualFixture();
  assert.equal((await run()).ok, true);
  const ready = link.state;
  for (const change of [
    { armed: true }, { boot_trigger: null }, { boot_trigger: true },
    { build: { ...ready.build, current: "10.00.81.84" } },
    { build: { ...ready.build, installed: "10.00.81.84" } },
    { installed: false }, { dir: "" },
  ]) {
    link.state = { ...ready, ...change };
    for (const op of [backend.start, backend.reload]) {
      await assert.rejects(op(g, { log() {} }), /G2/);
    }
  }
  assert.equal(link.startCalls, 1);
  assert.equal(link.stopCalls + link.reloadCalls, 0);
});

test("G2 will not start a different version if current changes during stop", async () => {
  const { link, run, g, backend } = manualFixture();
  assert.equal((await run()).ok, true);
  const stop = link.stop.bind(link);
  link.stop = async () => {
    const result = await stop();
    link.state.dir = "vother";
    return result;
  };
  await assert.rejects(backend.start(g, { log() {} }), /G2.*changed/);
  assert.equal(link.stopCalls, 1);
  assert.equal(link.startCalls, 1);
});

test("G2 retains the original selection across a cold start status refresh", async () => {
  const { link, run, g, backend } = manualFixture();
  assert.equal((await run()).ok, true);
  await link.stop();
  const status = link.status.bind(link);
  let reads = 0;
  link.status = () => {
    if (++reads === 2) link.state.dir = "vother";
    return status();
  };
  await assert.rejects(backend.reload(g, { log() {} }), /G2 selection changed/);
  assert.equal(link.startCalls, 1);
});

test("G2 leaves a session started by a second client alone", async () => {
  const { link, run, g, backend } = manualFixture();
  assert.equal((await run()).ok, true);
  const active = link.state.session;
  await link.stop();
  const status = link.status.bind(link);
  let reads = 0;
  link.status = () => {
    if (++reads === 2) link.state.session = active;
    return status();
  };
  assert.equal((await backend.reload(g, { log() {} })).ok, true);
  assert.equal(link.startCalls, 1);
  assert.equal(link.stopCalls, 1);
  assert.equal(link.reloadCalls, 0);
});

test("G2 refuses to stop another session after losing the inspected link", async () => {
  const { link, run, backend, g } = manualFixture();
  assert.equal((await run()).ok, true);
  const status = link.status.bind(link);
  link.status = async () => {
    const reply = await status();
    link.lost = new Error("disconnected");
    return reply;
  };
  await assert.rejects(backend.start(g, { log() {}, reconnect: async () => assert.fail("unexpected reconnect") }),
    /disconnected after the launch check/);
  assert.equal(link.stopCalls, 0);
});

test("G2 restart cannot accept another version's healthy report", async () => {
  const { link, run, g, backend } = manualFixture();
  assert.equal((await run()).ok, true);
  const start = link.start.bind(link);
  link.start = async () => {
    const r = await start();
    link.state.session.info!.dir = "vother";
    return r;
  };
  const result = await backend.start(g, { log() {}, healthTimeoutMs: 50 });
  assert.equal(result.ok, false);
  assert.equal(link.startCalls, 2);
  assert.equal(link.stopCalls, 1);
});

test("G2 joins a pending launch without stopping or starting it again", async () => {
  const { link, run, backend, g } = manualFixture();
  assert.equal((await run()).ok, true);
  const healthy = link.state.session;
  link.state.session = { running: true, info: null, health: null };
  const status = link.status.bind(link);
  let reads = 0;
  link.status = () => {
    if (++reads === 3) link.state.session = healthy;
    return status();
  };
  assert.equal((await backend.reload(g, { log() {}, healthTimeoutMs: 500 })).ok, true);
  assert.equal(link.stopCalls + link.reloadCalls, 0);
  assert.equal(link.startCalls, 1);
});

test("a G2 launch that never reports a UI times out without a restart loop", async () => {
  const { link, run, backend, g } = manualFixture();
  assert.equal((await run()).ok, true);
  link.state.session = { running: true, info: null, health: null };
  const result = await backend.reload(g, { log() {}, healthTimeoutMs: 40 });
  assert.equal(result.ok, false);
  assert.equal(link.stopCalls + link.reloadCalls, 0);
  assert.equal(link.startCalls, 1);
});

test("G2 waits for the health decision after the UI appears", async () => {
  const { link, run, backend, g } = manualFixture();
  assert.equal((await run()).ok, true);
  const info = link.state.session.info!;
  info.healthy = false;
  const status = link.status.bind(link);
  let reads = 0;
  link.status = () => {
    if (++reads === 3) info.healthy = true;
    return status();
  };
  const result = await backend.reload(g, { log() {}, healthTimeoutMs: 500 });
  assert.equal(result.ok, true);
  assert.equal(result.status?.session.info?.uiPid, info.uiPid);
  assert.equal(link.stopCalls + link.reloadCalls, 0);
});

test("manual G2 refuses stale, unknown or armed boot state even without an installed version", async () => {
  for (const change of [{ armed: true }, { boot_trigger: true }, { boot_trigger: null },
                        { build: { current: G2.build!, installed: null } }]) {
    const { link, run } = manualFixture();
    Object.assign(link.state, change);
    await assert.rejects(run(), /G2 (manual installation|build)/);
    assert.equal(link.stages.size, 0);
    assert.equal(link.commits.length + link.startCalls + link.boots.length, 0);
  }
});

test("manual G2 discards incomplete uploads and stops if state changes before commit", async () => {
  for (const mode of ["cut", "changed", "armed"]) {
    const { link, run } = manualFixture();
    const write = link.writeFile.bind(link);
    link.writeFile = async (path, data) => {
      await write(path, data);
      if (mode === "cut") throw new Error("interrupted upload");
      if (mode === "armed") link.state.armed = true;
      else Object.assign(link.state, { installed: true, dir: "vother" });
    };
    await assert.rejects(run(), /interrupted upload|changed during upload|boot start off/);
    assert.equal(link.stages.size, 0);
    assert.equal(link.commits.length + link.startCalls + link.settles.length, 0);
  }
});

test("manual G2 never launches or settles after an uncertain commit", async () => {
  for (const mode of ["cut", "wrong dir", "bad receipt", "trigger"]) {
    const { link, run } = manualFixture();
    const commit = link.commit.bind(link);
    link.commit = async stage => {
      const receipt = await commit(stage);
      if (mode === "cut") throw new Error("lost commit acknowledgement");
      if (mode === "wrong dir") link.state.dir = "vother";
      if (mode === "bad receipt") receipt.committed.installId = "";
      if (mode === "trigger") link.state.boot_trigger = true;
      return receipt;
    };
    await assert.rejects(run(), /lost commit|receipt mismatch|not current|boot start off/);
    assert.equal(link.commits.length, 1);
    assert.equal(link.startCalls + link.settles.length + link.boots.length, 0);
    assert.equal(link.state.armed, false);
  }
});

test("manual G2 rolls an unhealthy update back without arming either version", async () => {
  const { link, run } = manualFixture();
  const old = await run();
  assert.ok(old.ok);
  link.unhealthy.add("0.6.0");
  const result = await run("0.6.0");
  assert.equal(result.rolledBack, true, result.error);
  assert.equal(link.state.dir, old.plan.dir);
  assert.equal(link.state.armed, false);
  assert.deepEqual(link.settles.map(s => s.arm), [false]);
});

test("manual G2 preserves the recovery version when boot state changes before settlement", async () => {
  const { link, g, backend, run } = manualFixture();
  assert.ok((await run()).ok);
  const result = await backend.install(g, await g2Bundle("0.6.0"), { mods: ["demo"], bootStart: false },
    baseOpts([], { firmware: manual, step: (step: string) => { if (step === "finish") link.state.armed = true; } }));
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /boot start off/);
  assert.equal(link.settles.length, 1, "only the first install settled");
});
