// The O4 Air Unit (za530) as contract/firmware.json declares it: pinned firmware only, its values as
// flags (headless, bypass key, session access), and the same entry read by the C header and hosts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { genHeader } from "../../cli/src/gen.ts";
import type { Bundle, BundleMod } from "../src/bundle.ts";
import { beaconPlatforms, detectPlatform, firmware, firmwareFromBuild, firmwareInfo, KNOWN_PLATFORMS, platformFromUsbProduct } from "../src/contract.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { stayedEnforcing } from "../src/selinux.ts";
import { defaultSelection, resolveSelection } from "../src/plan.ts";

const core = (id: string, platforms?: string[]): BundleMod => ({
  manifest: validateManifest({
    schema: 2, id, name: id, version: "1.0.0", summary: "core", ...(platforms ? { platforms } : {}),
    build: { bins: { [id.replace(".", "_")]: { src: ["a.c"] } } },
  }),
  files: [],
});

const bundleOf = (mods: BundleMod[]): Bundle => ({
  meta: { schema: 2, name: "tinkerglass", version: "0.4.0", sdk: "1.0.0", runtime: { files: [] }, mods },
  files: new Map(),
  source: "local",
});

test("za530 is a platform of its own with pinned firmware entries only", () => {
  assert.ok(KNOWN_PLATFORMS.includes("za530"));
  const top = firmware as Record<string, unknown>;
  for (const key of ["firmware", "latest", "selinux_state", "adb_cmd_id"]) assert.equal(top[key], undefined, `no top-level ${key}`);
  const fw = firmwareInfo("01.00.0400", "za530");
  assert.equal(fw.status, "supported");
  assert.equal((firmware.platforms as Record<string, object>).za530.hasOwnProperty("latest"), false, "no latest: the pinned entries decide");
  assert.equal(fw.latest, "01.00.0400", "the newest supported pinned entry");
  // what a host says about another firmware names that entry, not a placeholder
  assert.match(stayedEnforcing(firmwareInfo("01.00.0300", "za530")), /tested on firmware 01\.00\.0400:/);
  assert.equal(fw.bootStart, false, "boot start is not validated on the air unit");
  assert.equal(firmwareFromBuild("10.00.17.07", "za530"), "01.00.0400");
  // nothing verified on one model applies to another
  assert.equal(firmwareInfo("01.00.0400", "zv902").status, "unknown");
  assert.equal(firmwareFromBuild("10.00.17.07", "zv902"), null);
  assert.equal(firmwareInfo("01.00.1600", "za530").status, "unknown");
});

test("the O4's differences are values: headless, its session access, no WMS ADB command", () => {
  const o4 = firmwareInfo("01.00.0400", "za530");
  assert.equal(o4.headless, true);
  assert.equal(o4.sessionAccess, "domain");
  assert.deepEqual(o4.selinuxState, ["0x11c5998"]);
  assert.equal(o4.adbCmdId, null);
  assert.equal(o4.installLayout, "versioned");
  assert.ok(o4.adbUnlock);
  assert.equal(o4.adbUnlock.script_path, "/data/dji/boot-adb.sh");
  assert.deepEqual(o4.blackbox?.allowed_commands, [`sh ${o4.adbUnlock.script_path}`]);
  for (const id of ["zv902", "zv300"]) {
    const fw = firmwareInfo(null, id);
    assert.equal(fw.headless, false, id);
    assert.equal(fw.sessionAccess, "permissive", id);
    assert.equal(fw.adbUnlock, null, id);
  }
});

test("the device code gets the O4's values compile-time; the Goggles 3 header stays as it was", () => {
  const o4 = genHeader("za530"), g3 = genHeader("zv902"), n3 = genHeader("zv300");
  assert.match(o4, /^#define TG_HEADLESS 1$/m);
  assert.match(o4, /^#define TG_SESSION_DOMAIN_ACCESS 1$/m);
  assert.match(o4, /^#define TG_BYPASS_KEY_CODE 200$/m);
  assert.match(o4, /^#define TG_SELINUX_STATE \{ 0x11c5998u \}$/m);
  assert.match(o4, /^#define TG_LIMIT_BOOT_ATTEMPTS_SAFE 3$/m);
  assert.match(o4, /^#define TG_LIMIT_BOOT_ATTEMPTS_MAX 5$/m);
  assert.match(o4, /^#define TG_INSTALL_DOMAIN_SERVER 1$/m);
  assert.match(o4, /^#define TG_REMOUNT_COMMAND "\/system\/bin\/mount"$/m);
  assert.equal(/^#define TG_NO_PERSISTENT_INSTALL 1$/m.test(o4), !firmwareInfo(null, "za530").persistentInstall);
  assert.match(o4, /^#define TG_BOOT_TRIGGER_STANZA 1$/m);
  assert.match(o4, /^#define TG_BOOT_STANZA "\/vendor\/etc\/init\/init\.e3t\.usb\.rc"$/m);
  assert.match(o4, /^#define TG_BOOT_STANZA_MARKER "\/vendor\/tinkerglass\/current\/bin\/tgd boot"$/m);
  assert.match(o4, /^#define TG_LIMIT_BOOT_STANZA_BYTES 65536$/m);
  assert.match(o4, /^#define TG_USB_MODE_DEFAULT_OFF 1$/m);
  assert.match(o4, /^#define TG_RESCUE_USB_CONFIG_ADB "rndis,mass_storage,bulk,acm,adb"$/m);
  assert.doesNotMatch(o4, /TG_RESCUE_\w*TCP/, "the rescue core keeps root ADB on USB only");
  for (const h of [g3, n3]) {
    assert.doesNotMatch(h, /TG_HEADLESS|TG_SESSION_DOMAIN_ACCESS|TG_INSTALL_DOMAIN_SERVER|TG_REMOUNT_COMMAND|TG_NO_PERSISTENT_INSTALL|TG_BOOT_TRIGGER_STANZA|TG_BOOT_STANZA|TG_USB_MODE_DEFAULT_OFF|TG_RESCUE_/);
    assert.doesNotMatch(h, /TG_LIMIT_BOOT_STANZA_BYTES/);
    assert.match(h, /^#define TG_BYPASS_KEY_CODE 158$/m);
    assert.match(h, /^#define TG_LIMIT_BOOT_ATTEMPTS_SAFE 2$/m);
    assert.match(h, /^#define TG_LIMIT_BOOT_ATTEMPTS_MAX 2$/m);
  }
  assert.doesNotMatch(o4, /TG_FLAT/);
});

test("the O4 is named by its product property, its USB product name or its beacon", () => {
  assert.equal(detectPlatform("e3t_za530"), "za530");
  assert.equal(platformFromUsbProduct("O4 Air Unit"), "za530");
  assert.equal(platformFromUsbProduct("O4-Pro"), "za530");
  assert.equal(platformFromUsbProduct("DJI Goggles 3"), null);
  assert.equal(platformFromUsbProduct("Goggles O4X"), null);
  assert.deepEqual(beaconPlatforms().map((b) => b.platform), ["za530"]);
});

test("a headless platform plans only the core modules that list it", () => {
  const b = bundleOf([
    core("core.display", ["zv902", "zv300"]), core("core.menu", ["zv902", "zv300"]),
    core("core.link", ["zv902", "zv300", "za530"]), core("core.rescue", ["za530"]), core("core.other"),
  ]);
  assert.deepEqual(resolveSelection(b, [], "01.00.0400", "za530").mods.map((m) => m.manifest.id).sort(), ["core.link", "core.other", "core.rescue"]);
  assert.deepEqual(resolveSelection(b, [], "01.00.1600", "zv902").mods.map((m) => m.manifest.id).sort(),
    ["core.display", "core.link", "core.menu", "core.other"], "the Goggles 3 keep their core modules, not the O4's rescue");
  const g3Only: BundleMod = {
    manifest: validateManifest({ schema: 2, id: "g3_only", name: "G3 only", version: "1.0.0", summary: "x", default: true, platforms: ["zv902"], build: { preload: { src: ["a.c"] } } }),
    files: [],
  };
  assert.throws(() => resolveSelection(bundleOf([g3Only]), ["g3_only"], "01.00.0400", "za530"), /not compatible with za530/);
  assert.deepEqual(defaultSelection(bundleOf([g3Only]), "za530"), []);
  // a schema 2 mod whose platforms is not a list keeps working everywhere, as before
  const legacy: BundleMod = {
    manifest: validateManifest({ schema: 2, id: "legacy", name: "Legacy", version: "1.0.0", summary: "x", platforms: { zv902: "1.0.1600" }, build: { preload: { src: ["a.c"] } } }),
    files: [],
  };
  assert.equal(resolveSelection(bundleOf([legacy]), ["legacy"], "01.00.0400", "za530").mods.length, 1);
});

test("the O4's rescue core enables root ADB on USB only, never on a TCP port", () => {
  const rescue = (firmware.platforms as Record<string, { rescue?: Record<string, unknown> }>).za530.rescue ?? {};
  assert.deepEqual(Object.keys(rescue).filter((k) => /tcp/i.test(k)), []);
  const src = readFileSync(new URL("../../../device/core/rescue/rescue.c", import.meta.url), "utf8");
  assert.doesNotMatch(src, /adb\.tcp|tcpip/);
});
