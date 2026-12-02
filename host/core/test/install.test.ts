// End-to-end install flow against fake goggles (host tgd + fake dji_glasses).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../testing.ts";
import { fileURLToPath } from "node:url";
import { buildHostTgd, fakeEnv, makeFakeRoot } from "../../../device/runtime/tgd/test/hostbuild.ts";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { firmwareInfo } from "../src/contract.ts";
import { status } from "../src/tgd.ts";
import { install, reloadSession, setBootMode, startSession, uninstall } from "../src/install.ts";
import { isRunning, sessionView } from "../src/session.ts";
import { validateManifest } from "../src/manifest.ts";
import { FakeGoggles } from "./fake.ts";

const { after, before, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TMP = mkdtempSync(join(tmpdir(), "install-"));
const TGD = join(TMP, "tgd");
const roots: string[] = [];
before(() => buildHostTgd(REPO, TGD));
after(() => {
  for (const r of roots) spawnSync(TGD, ["stop"], { env: fakeEnv(r) });
  rmSync(TMP, { recursive: true, force: true });
});

const fw = firmwareInfo("01.00.1600");
const quiet = () => {};

async function bundle(version: string) {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string, data: Uint8Array, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    files.set(path, data);
    return { path, sha256: await sha256Hex(data), size: data.length, mode, label } satisfies FileEntry;
  };
  const txt = (s: string) => new TextEncoder().encode(s);
  const meta: BundleMeta = {
    schema: 1, name: "tinkerglass", version, sdk: 1,
    runtime: {
      files: [
        await entry("bin/tgd", new Uint8Array(readFileSync(TGD)), "exec", "0755"),   // the host build runs "on the device"
        await entry("lib/loader.so", txt("loader"), "lib"),
        await entry("boot.rc", txt("boot rc"), "file"),
      ],
    },
    mods: [
      {
        manifest: validateManifest({ schema: 2, id: "core.display", name: "Display", version, summary: "s", build: { preload: { src: ["d.c"] } } }),
        files: [await entry("core/display.so", txt("display " + version), "lib")],
      },
      {
        manifest: validateManifest({
          schema: 2, id: "background", name: "Background", version, summary: "s", default: true,
          build: { preload: { src: ["b.c"] } }, config: { enabled: { type: "bool", label: "on", default: true } },
        }),
        files: [await entry("mods/background/background.so", txt("bg " + version), "lib")],
      },
    ],
  };
  return readBundle(writeBundle(meta, files), "official");
}

function goggles() {
  const root = mkdtempSync(join(TMP, "root-"));
  makeFakeRoot(root);
  roots.push(root);
  return new FakeGoggles(root);
}

test("fresh install: staged, committed, started, healthy; no config written (the schema has the defaults)", async () => {
  const dev = goggles();
  const res = await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(res.ok, true, res.error);
  const s = await status(dev);
  assert.equal(s?.version, "0.1.0");
  assert.equal(s?.session.running, true);
  assert.deepEqual(s?.mods?.map((m) => m.id), ["core.display", "background"]);
  assert.ok(!existsSync(join(dev.root, "data/vendor/tinkerglass/config/background.conf")));
  assert.ok(!existsSync(join(dev.root, "data/vendor/tinkerglass/stage")));
  assert.ok(!dev.commands.some((c) => /\/data\/local\/tmp|natartos/.test(c)), "nothing uses /data/local/tmp, no natartos lookup");
  assert.equal(dev.selinux, "Enforcing", "permissive only for the commit, enforcing again as after a boot");
});

test("SELinux: permissive only for the switch into the boot domain; --permissive keeps it (tg and the web app alike)", async () => {
  const dev = goggles();
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "ram", log: quiet, permissive: true });
  assert.equal(res.ok, true, res.error);
  assert.equal(dev.selinux, "Permissive");
  const r = await startSession(dev, { firmware: fw, log: quiet });
  assert.equal(r.ok, true);
  assert.deepEqual(dev.runconModes, ["Permissive", "Permissive"], "runcon only while permissive (install, start)");
  assert.equal(dev.selinux, "Enforcing", "enforcing again once tgd is in the boot domain");
  assert.deepEqual(r.denials, [], "read in a permissive window, not taken as 'none' from a refused read");
  assert.ok(dev.klogReads.includes("Permissive"));
});

test("update: previous version stays while the old session monitor still runs; config kept", async () => {
  const dev = goggles();
  const first = await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  writeFileSync(join(dev.root, "data/vendor/tinkerglass/config/background.conf"), "enabled=0\n");
  const finalizeModes: string[] = [];
  const sh = dev.sh.bind(dev);
  dev.sh = (cmd) => {
    if (/ finalize 2>&1$/.test(cmd)) finalizeModes.push(dev.selinux);
    return sh(cmd);
  };
  const res = await install(dev, await bundle("0.2.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(res.ok, true, res.error);
  // inspect /proc only in a permissive window; an active old tgd must keep its directory
  assert.deepEqual(finalizeModes, ["Permissive"]);
  assert.equal(dev.selinux, "Enforcing");
  const s = await status(dev);
  assert.equal(s?.version, "0.2.0");
  assert.deepEqual(s?.other_versions, [first.plan.dir]);
  assert.equal(readFileSync(join(dev.root, "data/vendor/tinkerglass/config/background.conf"), "utf8"), "enabled=0\n");
});

test("an update switches the running session to the new version, without the stock UI in between", async () => {
  const dev = goggles();
  const first = await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  const before = sessionView(await status(dev)).ui;
  const log = () => readFileSync(join(dev.root, "data/vendor/tinkerglass/log/tinkerglass.log"), "utf8");
  const stockStarts = () => (log().match(/starting the stock UI/g) ?? []).length;
  const n = stockStarts();
  const lines: string[] = [];
  const res = await install(dev, await bundle("0.2.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: (s) => lines.push(s) });
  assert.equal(res.ok, true, res.error);
  assert.ok(lines.some((l) => /switching the running session/.test(l)), lines.join("\n"));
  assert.ok(!lines.some((l) => /stopping the running session/.test(l)));
  assert.match(log(), /switching to .*0\.2\.0/);
  assert.equal(stockStarts(), n, "the stock UI did not come back");
  const s = await status(dev);
  assert.equal(s?.version, "0.2.0");
  assert.ok(sessionView(s).ui !== before, "a new UI");
  assert.deepEqual(s?.other_versions, [first.plan.dir], "the old session monitor still runs from the previous version");
});

test("an update that never gets healthy is rolled back", async () => {
  const dev = goggles();
  const first = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(first.ok, true);
  writeFileSync(join(dev.root, "ui.mode"), "silent");
  const res = await install(dev, await bundle("0.2.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet, healthTimeoutMs: 15000 });
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(readlinkSync(join(dev.root, "vendor/tinkerglass/current")), first.plan.dir);
  assert.match(readFileSync(join(dev.root, "data/vendor/tinkerglass/state/last_crash"), "utf8"), /not healthy/);
  assert.equal(dev.selinux, "Permissive", "a failed install leaves it permissive for debugging");
});

test("uninstall keeps settings, removes /vendor files", async () => {
  const dev = goggles();
  await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  writeFileSync(join(dev.root, "data/vendor/tinkerglass/config/background.conf"), "picture=Aurora\n");
  await uninstall(dev, false, fw, quiet);
  const root = join(dev.root, "vendor/tinkerglass");
  assert.ok(existsSync(root), "the running tgd executable's version stays until the next install");
  assert.ok(!existsSync(join(root, "current")), "uninstall removes the current link");
  assert.ok(!existsSync(join(root, "boot.rc")), "uninstall removes the boot rc");
  assert.ok(existsSync(join(dev.root, "data/vendor/tinkerglass/config/background.conf")));
  assert.equal(await status(dev), null);
  const reinstalled = await install(dev, await bundle("0.2.0"), { mods: ["background"], bootStart: false },
    { firmware: fw, target: "vendor", log: quiet });
  assert.equal(reinstalled.ok, true, reinstalled.error);
  assert.deepEqual((await status(dev))?.other_versions, []);
});

test("a firmware without a boot trigger installs the rc but does not arm", async () => {
  const dev = goggles();
  const lines: string[] = [];
  const unknown = firmwareInfo(null);
  assert.equal(unknown.bootStart, false);
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: true }, { firmware: unknown, target: "vendor", log: (s) => lines.push(s) });
  assert.equal(res.ok, true, res.error);
  assert.ok(lines.some((l) => /no known boot trigger/.test(l)));
  assert.equal((await status(dev))?.boot_start_installed, true, "the rc is part of the version");
  assert.equal((await status(dev))?.armed, false);
});

test("install with --boot-start arms boot start and plants the trigger", async () => {
  const dev = goggles();
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: true }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(res.ok, true, res.error);
  const s = await status(dev);
  assert.equal(s?.armed, true);
  assert.equal(s?.boot_trigger, true);
  const tag = readFileSync(join(dev.root, "cache/upgrade_test/upgrade_info"), "utf8");
  assert.match(tag, /upgrade_tag:client_saved_cmd_size/);
});

test("start at power-on turned off during the final check: the install leaves it off", async () => {
  const dev = goggles();
  let off = false;
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: true }, {
    firmware: fw, target: "vendor", log: quiet,
    running: () => { off = true; },          // the early report: the check is still to come
    bootStartWanted: () => !off,
  });
  assert.equal(res.ok, true, res.error);
  const s = await status(dev);
  assert.equal(s?.armed, false);
  assert.equal(s?.boot_trigger, false);
});

test("tg boot never|off|on: the kill switch and boot start, no step in between opening more", async () => {
  const dev = goggles();
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: true }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(res.ok, true, res.error);
  const o = { firmware: fw, log: quiet };
  const mode = async () => {
    const s = await status(dev);
    return { never: s?.disabled, armed: s?.armed, trigger: s?.boot_trigger, running: s?.session.running };
  };

  await setBootMode(dev, "never", o);
  assert.deepEqual(await mode(), { never: true, armed: true, trigger: true, running: false },
    "the session stops; the trigger stays for the next boot to prove the handoff (tgd boot then removes it)");
  const byHand = await startSession(dev, { firmware: fw, log: quiet }).catch((e: Error) => ({ ok: false, error: e.message }));
  assert.equal(byHand.ok, false, "not even started by hand");
  assert.equal((await status(dev))?.session.running, false);

  await setBootMode(dev, "off", o);
  assert.deepEqual(await mode(), { never: false, armed: false, trigger: false, running: false });

  await setBootMode(dev, "never", o);
  await setBootMode(dev, "on", o);
  assert.deepEqual(await mode(), { never: false, armed: true, trigger: true, running: false });

  // arming that fails leaves the kill switch as it was
  await setBootMode(dev, "off", o);
  await setBootMode(dev, "never", o);
  rmSync(join(dev.root, "vendor/tinkerglass/boot.rc"));
  await assert.rejects(setBootMode(dev, "on", o), /boot start is not installed/);
  assert.deepEqual(await mode(), { never: true, armed: false, trigger: false, running: false });
});

test("RAM try: tgd mounts it, nothing persistent on /vendor; data dirs get the contract mode", async () => {
  const dev = goggles();
  mkdirSync(join(dev.root, "vendor/tinkerglass"));
  const res = await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "ram", log: quiet });
  assert.equal(res.ok, true, res.error);
  const s = await status(dev);
  assert.equal(s?.ram, true);
  assert.equal(s?.tree, null);
  assert.ok(!existsSync(join(dev.root, "mounts/remount.log")), "/vendor never remounted");
  assert.equal((statSync(join(dev.root, "data/vendor/tinkerglass")).mode & 0o777).toString(8), "771");
  assert.ok(!dev.commands.some((c) => /mount -t tmpfs|mkdir -p '?\/vendor/.test(c)), "host code mounts nothing on /vendor");
  await uninstall(dev, false, fw, quiet);
  assert.ok(!existsSync(join(dev.root, "mounts/vendor/tinkerglass.tmpfs")));
});

test("natartos files: a RAM try leaves them, a real install removes them", async () => {
  const dev = goggles();
  mkdirSync(join(dev.root, "vendor/natartos"), { recursive: true });
  writeFileSync(join(dev.root, "vendor/natartos/manifest.json"), '{"natartos_version": "v0.1.0-test", "x": 1}');
  const ram = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "ram", log: quiet, replaceNatartos: true });
  assert.equal(ram.ok, true, ram.error);
  assert.ok(existsSync(join(dev.root, "vendor/natartos")), "RAM try keeps them");
  const real = await install(dev, await bundle("0.2.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet, replaceNatartos: true });
  assert.equal(real.ok, true, real.error);
  assert.ok(!existsSync(join(dev.root, "vendor/natartos")), "real install removes them");
  assert.equal((await status(dev))?.ram, false);
});

test("natartos-era leftovers in /data go with a real install, also without /vendor/natartos", async () => {
  const dev = goggles();
  const tmp = join(dev.root, "data/local/tmp");
  mkdirSync(join(tmp, "eyepiece"), { recursive: true });
  for (const f of ["eyepiece/eyepiece_bridge", "eyepiece.lock", "eyepiece.log", "eyepiece.log.1", "fb_shared", "other.txt"])
    writeFileSync(join(tmp, f), "x");
  const ram = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "ram", log: quiet, replaceNatartos: true });
  assert.equal(ram.ok, true, ram.error);
  assert.ok(existsSync(join(tmp, "eyepiece")), "RAM try keeps them");
  const real = await install(dev, await bundle("0.2.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet, replaceNatartos: true });
  assert.equal(real.ok, true, real.error);
  for (const f of ["eyepiece", "eyepiece.lock", "eyepiece.log", "eyepiece.log.1", "fb_shared"])
    assert.ok(!existsSync(join(tmp, f)), `${f} removed`);
  assert.ok(existsSync(join(tmp, "other.txt")), "anything else stays");
});

test("without the natartos migration an install leaves natartos and its leftovers alone", async () => {
  const dev = goggles();
  mkdirSync(join(dev.root, "vendor/natartos"), { recursive: true });
  mkdirSync(join(dev.root, "data/local/tmp/eyepiece"), { recursive: true });
  const real = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(real.ok, true, real.error);
  assert.ok(existsSync(join(dev.root, "vendor/natartos")) && existsSync(join(dev.root, "data/local/tmp/eyepiece")));
  assert.ok(!dev.commands.some((c) => /natartos|\/data\/local\/tmp/.test(c)), "not even looked for");
});

test("the mods count as running at the loader's early report; finalize still waits for tgd's check", async () => {
  const dev = goggles();
  await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  let at = -1;
  const phases: string[] = [];
  const res = await install(dev, await bundle("0.2.0"), { mods: [], bootStart: false }, {
    firmware: fw, target: "vendor", log: quiet,
    running: (s) => { at = dev.commands.length; assert.ok(isRunning(s)); },
    session: (p) => phases.push(p.phase),
  });
  assert.equal(res.ok, true, res.error);
  assert.ok(at > 0, "running was reported");
  assert.ok(!dev.commands.slice(0, at).some((c) => / finalize/.test(c)), "nothing finalized before the report");
  assert.ok(dev.commands.slice(at).some((c) => / finalize/.test(c)), "finalized afterwards");
  assert.equal(phases.at(-1), "healthy");
});

test("a start that looks fine early but never gets healthy is still rolled back", async () => {
  const dev = goggles();
  const first = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  writeFileSync(join(dev.root, "ui.mode"), "late-crash");
  let early = false;
  const res = await install(dev, await bundle("0.2.0"), { mods: [], bootStart: false }, {
    firmware: fw, target: "vendor", log: quiet, healthTimeoutMs: 15000, running: () => { early = true; },
  });
  assert.equal(early, true, "the early report was seen");
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(readlinkSync(join(dev.root, "vendor/tinkerglass/current")), first.plan.dir);
});

test("settings: a running session reloads its UI, without the stock UI in between", async () => {
  const dev = goggles();
  await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  const before = sessionView(await status(dev)).ui;
  const stockStarts = () => (readFileSync(join(dev.root, "data/vendor/tinkerglass/log/tinkerglass.log"), "utf8").match(/starting the stock UI/g) ?? []).length;
  const n = stockStarts();
  const r = await reloadSession(dev, { firmware: fw, log: quiet });
  assert.equal(r.ok, true);
  const after = sessionView(r.status);
  assert.ok(after.ui && after.ui !== before, "a new UI");
  assert.equal(stockStarts(), n, "the stock UI did not come back");
});
