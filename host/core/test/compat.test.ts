import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { sha256Hex, type FileEntry } from "../src/bundle.ts";
import { device } from "../src/contract.ts";
import {
  COMPAT_RULES, checkManifest, checkModDir, checkRelease, discoverModDirs, getCompatProfile, stripComments,
  type CompatArtifact, type CompatIssue, type CompatReport,
} from "../src/mod/compat.ts";
import { validateManifest, type Manifest } from "../src/mod/manifest.ts";
import { writeModRelease } from "../src/mod/release.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const baseManifest = (extra: Record<string, unknown> = {}): Manifest => validateManifest({
  schema: 3, sdk: "^1.0.0", id: "demo", name: "Demo", version: "1.0.0", summary: "test",
  platforms: { zv300: "1.0.900" },
  build: { preload: { src: ["main.c"] } },
  ...extra,
});

const ruleIds = (r: CompatReport) => r.issues.map((i) => i.rule);
const byRule = (r: CompatReport, rule: string) => r.issues.filter((i) => i.rule === rule);

/** Minimal ELF64 little-endian builder: AArch64 shared object by default, with dynamic
 *  dependencies, exported symbols and their data (string/int/bytes/null for a code symbol). */
type SymValue = string | number | null | Uint8Array;

function makeElf(opts: {
  machine?: number; type?: number; needed?: string[]; textrel?: boolean; exports?: Record<string, SymValue>;
} = {}): Uint8Array {
  const machine = opts.machine ?? 183;
  const type = opts.type ?? 3;
  const te = new TextEncoder();
  const dynstr: number[] = [0];
  const addStr = (s: string) => {
    const off = dynstr.length;
    for (const b of te.encode(s)) dynstr.push(b);
    dynstr.push(0);
    return off;
  };
  const needed = opts.needed ?? [];
  const neededOff = needed.map(addStr);
  const exports = Object.entries(opts.exports ?? {});
  const symNames = exports.map(([name]) => addStr(name));
  const dynstrBytes = Uint8Array.from(dynstr);

  const rodata: number[] = [];
  const syms = exports.map(([, value], i) => {
    if (value === null) return { nameOff: symNames[i], info: (1 << 4) | 2, shndx: 1, value: 0, size: 0 };
    let bytes: Uint8Array;
    if (typeof value === "string") {
      const b = te.encode(value);
      bytes = new Uint8Array(b.length + 1);
      bytes.set(b);
    } else if (typeof value === "number") {
      bytes = new Uint8Array(4);
      new DataView(bytes.buffer).setInt32(0, value, true);
    } else bytes = value;
    const off = rodata.length;
    for (const b of bytes) rodata.push(b);
    return { nameOff: symNames[i], info: (1 << 4) | 1, shndx: 4, value: 0x4000 + off, size: bytes.length };
  });
  const rodataBytes = Uint8Array.from(rodata);

  const dynEntries: [bigint, bigint][] = neededOff.map((off): [bigint, bigint] => [1n, BigInt(off)]);
  if (opts.textrel) dynEntries.push([22n, 0n]);
  dynEntries.push([0n, 0n]);
  const dynamic = new Uint8Array(dynEntries.length * 16);
  dynEntries.forEach(([tag, val], i) => {
    const v = new DataView(dynamic.buffer);
    v.setBigUint64(i * 16, tag, true);
    v.setBigUint64(i * 16 + 8, val, true);
  });

  const dynsym = new Uint8Array((syms.length + 1) * 24);
  syms.forEach((s, i) => {
    const b = (i + 1) * 24;
    const v = new DataView(dynsym.buffer);
    v.setUint32(b, s.nameOff, true);
    v.setUint8(b + 4, s.info);
    v.setUint16(b + 6, s.shndx, true);
    v.setBigUint64(b + 8, BigInt(s.value), true);
    v.setBigUint64(b + 16, BigInt(s.size), true);
  });

  const align8 = (n: number) => (n + 7) & ~7;
  let cursor = 64;
  const place = (data: Uint8Array) => {
    cursor = align8(cursor);
    const off = cursor;
    cursor += data.length;
    return off;
  };
  const offDynstr = place(dynstrBytes);
  const offDynsym = place(dynsym);
  const offDynamic = place(dynamic);
  const offRodata = place(rodataBytes);
  const shoff = align8(cursor);
  const total = shoff + 5 * 64;
  const out = new Uint8Array(total);
  out.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
  const v = new DataView(out.buffer);
  v.setUint16(16, type, true);
  v.setUint16(18, machine, true);
  v.setUint32(20, 1, true);
  v.setBigUint64(40, BigInt(shoff), true);
  v.setUint16(58, 64, true);
  v.setUint16(60, 5, true);
  v.setUint16(62, 0, true);
  out.set(dynstrBytes, offDynstr);
  out.set(dynsym, offDynsym);
  out.set(dynamic, offDynamic);
  out.set(rodataBytes, offRodata);

  const section = (idx: number, s: { type: number; flags?: number; addr?: number; offset: number; size: number; link?: number; entsize?: number }) => {
    const b = shoff + idx * 64;
    v.setUint32(b + 4, s.type, true);
    v.setBigUint64(b + 8, BigInt(s.flags ?? 0), true);
    v.setBigUint64(b + 16, BigInt(s.addr ?? 0), true);
    v.setBigUint64(b + 24, BigInt(s.offset), true);
    v.setBigUint64(b + 32, BigInt(s.size), true);
    v.setUint32(b + 40, s.link ?? 0, true);
    v.setBigUint64(b + 56, BigInt(s.entsize ?? 0), true);
  };
  section(1, { type: 3, offset: offDynstr, size: dynstrBytes.length });
  section(2, { type: 11, offset: offDynsym, size: dynsym.length, link: 1, entsize: 24 });
  section(3, { type: 6, offset: offDynamic, size: dynamic.length, link: 1, entsize: 16 });
  section(4, { type: 1, flags: 2, addr: 0x4000, offset: offRodata, size: rodataBytes.length });
  return out;
}

const sdkParts = device.sdk.split(".").map(Number);

function preloadElf(extra: Record<string, SymValue> = {}, opts: Parameters<typeof makeElf>[0] = {}): Uint8Array {
  return makeElf({
    ...opts,
    exports: {
      tg_mod_init: null,
      tg_mod_id: "demo",
      tg_mod_sdk_major: sdkParts[0],
      tg_mod_sdk_minor: sdkParts[1],
      tg_mod_sdk_patch: sdkParts[2],
      ...extra,
    },
  });
}

const releaseZip = async (manifest: Manifest, files: { path: string; data: Uint8Array; mode: "0755" | "0644"; label: FileEntry["label"] }[]) => {
  const map = new Map<string, Uint8Array>();
  const entries: FileEntry[] = [];
  for (const f of files) {
    map.set(f.path, f.data);
    entries.push({ path: f.path, sha256: await sha256Hex(f.data), size: f.data.length, mode: f.mode, label: f.label });
  }
  return writeModRelease({ schema: 1, sdk: device.sdk, manifest, files: entries }, map);
};

const artifact = (path: string, data: Uint8Array): CompatArtifact => ({ path, data });
const demoPreload = (data: Uint8Array) => artifact("mods/demo/demo.so", data);

test("N3, G2 and G3 compatibility profiles come from the contract", () => {
  const n3 = getCompatProfile("n3");
  assert.equal(n3.platform, "zv300");
  assert.equal(n3.firmware, "01.00.0900");
  assert.equal(n3.enforcing, true);
  assert.equal(n3.flatVendor, true);
  assert.equal(n3.installLayout, "vendor_flat");
  assert.equal(n3.currentDir, "/data/tinkerglass/current");
  assert.equal(n3.ram, false);
  assert.equal(n3.usbMode, false);
  const g2 = getCompatProfile("g2");
  assert.equal(g2.platform, "zv900");
  assert.equal(g2.name, "DJI Goggles 2");
  assert.equal(g2.firmware, "01.12.0000");
  assert.equal(g2.enforcing, false);
  assert.equal(g2.flatVendor, false);
  assert.equal(g2.installLayout, "data");
  assert.equal(g2.currentDir, "/data/tinkerglass/current");
  assert.equal(g2.vendorRoot, "/data/tinkerglass/current");
  assert.equal(g2.dataRoot, "/data/tinkerglass");
  assert.equal(g2.ram, false);
  assert.equal(g2.usbMode, false);
  assert.equal(g2.bootStart, false);
  assert.equal(getCompatProfile("g2", "01.12.0000").firmware, "01.12.0000");
  const g3 = getCompatProfile("g3");
  assert.equal(g3.platform, "zv902");
  assert.equal(g3.firmware, "01.00.1600");
  assert.equal(g3.enforcing, false);
  assert.equal(g3.flatVendor, false);
  assert.equal(g3.installLayout, "versioned");
  assert.equal(g3.currentDir, "/vendor/tinkerglass/current");
  assert.equal(g3.usbMode, true);
  assert.throws(() => getCompatProfile("n3", "01.00.1600"), /not zv300/);
  assert.throws(() => getCompatProfile("g2", "01.05.0000"), /not zv900.*01\.12\.0000.*10\.00\.81\.84/);
  assert.throws(() => getCompatProfile("g3", "01.00.9999"), /not zv902/);
  assert.throws(() => getCompatProfile("unknown" as never), /unknown compatibility target.*n3, g2 or g3/);
  assert.ok(COMPAT_RULES.some((r) => r.id === "n3.selinux-bypass" && r.severity === "error"));
  assert.ok(COMPAT_RULES.some((r) => r.id === "g2.vendor-write" && r.severity === "error"));
  assert.ok(COMPAT_RULES.some((r) => r.id === "g2.range-unverified" && r.severity === "warning"));
});

test("manifest rules gate the target platform, firmware range and SDK", () => {
  const wrongPlatform = checkManifest(baseManifest({ platforms: { zv902: "1.0.1600" } }), { target: "n3" });
  assert.equal(wrongPlatform.ok, false);
  assert.deepEqual(ruleIds(wrongPlatform), ["manifest.platform-missing"]);
  assert.match(wrongPlatform.issues[0].message, /no "zv300" entry/);

  const wrongRange = checkManifest(baseManifest({ platforms: { zv300: "1.0.1600" } }), { target: "n3" });
  assert.equal(wrongRange.ok, false);
  assert.equal(wrongRange.issues[0].rule, "manifest.platform-range");
  assert.match(wrongRange.issues[0].message, /does not include firmware 01\.00\.0900/);

  const wrongSdk = checkManifest(baseManifest({ sdk: "^2.0.0" }), { target: "n3" });
  assert.equal(wrongSdk.ok, false);
  assert.ok(byRule(wrongSdk, "manifest.sdk").length === 1);

  const good = checkManifest(baseManifest(), { target: "n3" });
  assert.equal(good.ok, true, JSON.stringify(good.issues));
  assert.deepEqual(good.issues, []);

  const g3 = checkManifest(baseManifest({ platforms: { zv902: "1.0.1600" } }), { target: "g3" });
  assert.equal(g3.ok, true, JSON.stringify(g3.issues));
});

test("G2 manifest rules require exact zv900 firmware and reject core.link (core.hub is available via GFLY)", () => {
  const good = checkManifest(baseManifest({ platforms: { zv900: "1.12.0" } }), { target: "g2" });
  assert.equal(good.ok, true, JSON.stringify(good.issues));
  assert.deepEqual(good.issues, []);

  const missing = checkManifest(baseManifest({ platforms: { zv300: "1.0.900" } }), { target: "g2" });
  assert.equal(missing.ok, false);
  assert.deepEqual(ruleIds(missing), ["manifest.platform-missing"]);
  assert.match(missing.issues[0].message, /no "zv900" entry/);
  assert.match(missing.issues[0].hint ?? "", /"zv900": "1\.12\.0"/);

  const wrongRange = checkManifest(baseManifest({ platforms: { zv900: "1.0.0" } }), { target: "g2" });
  assert.equal(wrongRange.ok, false);
  assert.equal(byRule(wrongRange, "manifest.platform-range").length, 1);
  assert.equal(byRule(wrongRange, "g2.range-unverified").length, 1);

  const wildcard = checkManifest(baseManifest({ platforms: { zv900: "*" } }), { target: "g2" });
  assert.equal(wildcard.ok, true, JSON.stringify(wildcard.issues));
  assert.deepEqual(ruleIds(wildcard), ["g2.range-unverified"]);
  assert.equal(wildcard.summary.warnings, 1);
  assert.match(wildcard.issues[0].message, /exact firmware 1\.12\.0 \(build 10\.00\.81\.84\)/);

  const range = checkManifest(baseManifest({ platforms: { zv900: ">=1.12.0" } }), { target: "g2" });
  assert.equal(range.ok, true, JSON.stringify(range.issues));
  assert.deepEqual(ruleIds(range), ["g2.range-unverified"]);

  const hub = checkManifest(baseManifest({ platforms: { zv900: "1.12.0" }, requires: { "core.hub": "^1.0.0" } }), { target: "g2" });
  assert.equal(hub.ok, true, JSON.stringify(hub.issues));
  assert.deepEqual(hub.issues, []);

  const link = checkManifest(baseManifest({ platforms: { zv900: "1.12.0" }, requires: { "core.link": "^1.0.0" } }), { target: "g2" });
  assert.equal(link.ok, false);
  const linkIssue = byRule(link, "g2.core-unavailable")[0];
  assert.equal(linkIssue.severity, "error");
  assert.match(linkIssue.message, /core\.link/);

  const g3 = checkManifest(baseManifest({ platforms: { zv902: "1.0.1600" }, requires: { "core.hub": "^1.0.0" } }), { target: "g3" });
  assert.equal(g3.ok, true, JSON.stringify(g3.issues));
});

test("legacy schema 2 manifests warn rather than block", () => {
  const legacy = validateManifest({
    schema: 2, id: "old", name: "Old", version: "1.0.0", summary: "test",
    firmware: ["01.00.1600"], build: { preload: { src: ["old.c"] } },
  });
  const r = checkManifest(legacy, { target: "n3" });
  assert.equal(r.ok, true);
  assert.deepEqual(ruleIds(r), ["manifest.legacy", "manifest.legacy"]);
  assert.match(r.issues[0].message, /cannot declare platforms\.zv300/);
  assert.match(r.issues[1].message, /does not include 01\.00\.0900/);
});

test("source rules catch N3 hazards, strip comments and skip tests", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-compat-"));
  try {
    writeFileSync(join(dir, "mod.json"), JSON.stringify(baseManifest()));
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "main.c"), [
      "#include <fcntl.h>",
      "const char *g3 = \"ZV902Resources_GetBackgroundExternalBitmap\";",
      "int f(void) {",
      "  open(\"/vendor/tinkerglass/current/x\", O_RDONLY);",
      "  setenforce(0);",
      "  mkdir(\"/vendor/x\", 0755);",
      "  open(\"/vendor/tg_demo\", O_WRONLY | O_CREAT, 0644);",
      "  const char *t = \"/cache/upgrade_test/upgrade_info\";",
      "  char *d = getenv(\"TG_RUN_ROOT\");",
      "  system(\"helper\");",
      "  int fd = open(\"/dev/usb-ffs/tgv/ep1\", O_RDWR);",
      "  open(\"/dev/mem\", O_RDONLY);",
      "  // setenforce(0) /dev/mem /cache/upgrade_test /vendor/tinkerglass ZV902",
      "  /* /dev/mem",
      "     /vendor/tinkerglass */",
      "  return fd;",
      "}",
    ].join("\n"));
    writeFileSync(join(dir, "test/ignored.c"), "void g(void) { open(\"/dev/mem\", 0); open(\"/vendor/tinkerglass/x\", 0); }\n");
    const r = checkModDir(dir, { target: "n3" });
    assert.equal(r.ok, false);
    assert.equal(r.mod?.id, "demo");
    const count = (rule: string) => byRule(r, rule).length;
    assert.equal(count("source.hardcoded-path"), 2);
    assert.equal(count("n3.selinux-bypass"), 2);
    assert.equal(count("n3.vendor-write"), 2);
    assert.equal(count("n3.boot-trigger"), 1);
    assert.equal(count("n3.data-exec"), 1);
    assert.equal(count("n3.usb-mode"), 1);
    assert.equal(count("n3.g3-symbol"), 1);
    for (const i of r.issues) {
      assert.ok((i.file ?? "").startsWith("main.c"), `unexpected file ${i.file}`);
      assert.ok((i.line ?? 0) > 0);
    }
    assert.equal(byRule(r, "n3.selinux-bypass")[0].line, 5);
    assert.equal(byRule(r, "n3.data-exec")[0].line, 10);
    assert.equal(byRule(r, "n3.boot-trigger")[0].file, "main.c");

    const g3 = checkModDir(dir, { target: "g3" });
    assert.ok(byRule(g3, "source.hardcoded-path").every((i) => i.severity === "warning"));
    assert.ok(!g3.issues.some((i) => i.rule.startsWith("n3.")), "N3-only rules do not run for G3");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G2 source rules catch data-layout hazards, strip comments and skip tests", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-compat-g2-"));
  try {
    writeFileSync(join(dir, "mod.json"), JSON.stringify(baseManifest({ platforms: { zv900: "1.12.0" } })));
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "main.c"), [
      "#include <fcntl.h>",
      "#include \"tg_hub.h\"",
      "const char *g3 = \"ZV902Resources_GetBackgroundExternalBitmap\";",
      "int f(void) {",
      "  mkdir(\"/vendor/x\", 0755);",
      "  open(\"/vendor/tinkerglass/current/x\", O_WRONLY | O_CREAT, 0644);",
      "  setenforce(0);",
      "  int enforcing = selinux_enforcing;",
      "  const char *t = \"/cache/upgrade_test/upgrade_info\";",
      "  const char *boot = \"ctl.loadrc\";",
      "  const char *prop = \"dji.tinkerglass.boot\";",
      "  int fd = open(\"/dev/usb-ffs/tgv/ep1\", O_RDWR);",
      "  open(\"/data/tinkerglass/current/x\", O_RDONLY);",
      "  const char *hub = \"hub/hub.sock\";",
      "  const char *link = \"TG_FILE_LINK_LOCK\";",
      "  const char *menu = \"MxBindableAbstractMenu_AddItemFromData\";",
      "  int item = 0x248;",
      "  int planes = 0xb0;",
      "  const char *in = \"/dev/input/event3\";",
      "  const char *joy = \"omc_keys\";",
      "  const char *key = \"TG_KEY_UP_DEV\";",
      "  const char *audio = \"dji.audio_service\";",
      "  const char *marker = \"/tmp/boot_music_play_done\";",
      "  const char *ui = \"dji.glasses_service\";",
      "  const char *mute = \"/cache/mute_sound\";",
      "  char *d = getenv(\"TG_RUN_ROOT\");",
      "  system(\"helper\");",
      "  open(\"/dev/mem\", O_RDONLY);",
      "  // setenforce(0) /dev/mem /cache/upgrade_test /vendor/tinkerglass ZV902 omc_keys MxBindableAbstractMenu 0x248 0xb0 /dev/input/event dji.audio_service",
      "  /* /dev/mem",
      "     /vendor/tinkerglass */",
      "  return fd;",
      "  unsigned char blob[] = { 0x00, 0x44, 0xb0, 0x80, 0x11 };",
      "  write_plane(frame + 0xb0, 0x01, 0x02, 0x03);",
      "  int item2 = 0x248UL;",
      "  int planes2 = 0xb0u;",
      "  unsigned char table2[] = {",
      "    0x44, 0xfc, 0xb0, 0x80, 0x00,",
      "  };",
      "  static const unsigned char table3[] = {",
      "    0x00, 0xb0 };",
      "  creat(\"/vendor/creat.bin\", 0644);",
      "  const char *usb2 = \"TG_USB_MODE_GUID\";",
      "  const char *dt = \"double_tap\";",
      "  const char *stream = \"TG_FILE_STREAM_SOCKET\";",
      "  tg_hub_init(); tg_hub_subscribe();",
      "}",
    ].join("\n"));
    writeFileSync(join(dir, "test/ignored.c"), "void g(void) { open(\"/dev/mem\", 0); open(\"/vendor/tinkerglass/x\", 0); setenforce(0); }\n");
    const r = checkModDir(dir, { target: "g2" });
    assert.equal(r.ok, false);
    const count = (rule: string) => byRule(r, rule).length;
    assert.equal(count("source.hardcoded-path"), 2);
    assert.ok(byRule(r, "source.hardcoded-path").every((i) => i.severity === "error" && /Goggles 2/.test(i.message)));
    assert.match(byRule(r, "source.hardcoded-path")[0].hint ?? "", /TG_CURRENT_DIR/);
    assert.equal(count("g2.vendor-write"), 3);
    assert.equal(count("g2.selinux-bypass"), 3);
    assert.equal(count("g2.boot-trigger"), 3);
    assert.equal(count("g2.usb-mode"), 2);
    assert.equal(count("g2.g3-symbol"), 1);
    assert.equal(count("g2.core-unavailable"), 1);
    assert.ok(byRule(r, "g2.core-unavailable").every((i) => i.severity === "warning"));
    assert.ok(byRule(r, "g2.core-unavailable").some((i) => /control link.*2 references in this file/.test(i.message)));
    assert.ok(!r.issues.some((i) => /core\.hub/.test(i.message)), "core.hub is available on G2 via GFLY");
    assert.equal(count("g2.realview"), 1);
    assert.match(byRule(r, "g2.realview")[0].message, /double_tap/);
    assert.equal(count("g2.ui-layout"), 6, "byte tables containing 0xb0 are ignored, but executable offsets and C integer suffixes are not");
    assert.equal(count("g2.input"), 3);
    assert.equal(count("g2.boot-owned"), 4);
    assert.equal(count("n3.data-exec"), 0);
    assert.ok(!r.issues.some((i) => i.rule.startsWith("n3.")), "N3-only rules do not run for G2");
    for (const i of r.issues) {
      assert.ok((i.file ?? "").startsWith("main.c"), `unexpected file ${i.file}`);
      assert.ok((i.line ?? 0) > 0);
    }
    assert.equal(byRule(r, "g2.selinux-bypass")[0].line, 7);
    assert.equal(byRule(r, "g2.boot-trigger")[0].line, 9);
    assert.equal(byRule(r, "g2.input")[0].line, 19);
    assert.equal(byRule(r, "g2.boot-owned")[3].line, 25);

    const g3 = checkModDir(dir, { target: "g3" });
    assert.ok(!g3.issues.some((i) => i.rule.startsWith("g2.")), "G2-only rules do not run for G3");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G2 byte-table detection stays linear on long whitespace", () => {
  const d = mkdtempSync(join(tmpdir(), "tg-compat-g2-bytes-"));
  try {
    writeFileSync(join(d, "mod.json"), JSON.stringify(baseManifest({ platforms: { zv900: "1.12.0" } })));
    writeFileSync(join(d, "main.c"), `void f(void) {\n  int offset = 0xb0${" ".repeat(5000)}x;\n  static const unsigned char table[] = {\n    0x00, 0xb0 };\n}\n`);
    const r = checkModDir(d, { target: "g2" });
    assert.equal(byRule(r, "g2.ui-layout").length, 1, JSON.stringify(r.issues));
    assert.match(byRule(r, "g2.ui-layout")[0].message, /0xb0/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("stripComments keeps line numbers and string literals", () => {
  const text = "a // /dev/mem\nb /* setenforce\n/dev/mem */ c \"setenforce\"\n";
  const out = stripComments(text);
  const lines = out.split("\n");
  assert.equal(lines.length, text.split("\n").length);
  assert.ok(!out.includes("setenforce\n/dev/mem") && !lines[0].includes("/dev/mem"));
  assert.ok(!lines[1].includes("setenforce"));
  assert.ok(!lines[2].startsWith("/dev/mem"));
  assert.ok(lines[2].includes("\"setenforce\""));
});

test("artifact rules validate ELF architecture, deps, exports and SDK", () => {
  const check = (data: Uint8Array, manifest = baseManifest()) =>
    checkManifest(manifest, { target: "n3", artifacts: [demoPreload(data)] });
  const issues = (r: CompatReport, rule: string): CompatIssue[] => byRule(r, rule);

  const good = check(preloadElf());
  assert.equal(good.ok, true, JSON.stringify(good.issues));
  assert.deepEqual(ruleIds(good), []);

  assert.ok(issues(check(makeElf({ machine: 62, exports: { tg_mod_init: null } })), "artifact.elf").some((i) => /not an AArch64/.test(i.message)));
  assert.ok(issues(check(makeElf({ type: 2, exports: { tg_mod_init: null } })), "artifact.elf").some((i) => /not a shared object or PIE/.test(i.message)));
  assert.ok(issues(check(new Uint8Array([0, 1, 2])), "artifact.elf").some((i) => /not a valid 64-bit ELF/.test(i.message)));
  assert.ok(issues(check(preloadElf({}, { needed: ["libfoo.so"] })), "artifact.elf-needed").some((i) => /libfoo\.so/.test(i.message)));
  assert.ok(issues(check(preloadElf({}, { textrel: true })), "artifact.elf-textrel").length === 1);

  const missing = issues(check(makeElf({ exports: { tg_mod_init: null } })), "artifact.preload-symbols")[0];
  assert.match(missing.message, /tg_mod_id/);
  assert.match(missing.message, /tg_mod_sdk_major/);

  const wrongId = issues(check(preloadElf({ tg_mod_id: "other" })), "artifact.preload-id")[0];
  assert.match(wrongId.message, /"other", expected "demo"/);

  const newer = issues(check(preloadElf({ tg_mod_sdk_major: sdkParts[0] + 1 })), "artifact.preload-sdk")[0];
  assert.match(newer.message, /incompatible with the app SDK/);

  const missingArtifact = checkManifest(baseManifest(), { target: "n3", sourceKind: "release", artifacts: [] });
  assert.equal(missingArtifact.ok, false);
  assert.ok(byRule(missingArtifact, "artifact.missing").some((i) => i.file === "mods/demo/demo.so"));

  const bins = baseManifest({ build: { preload: { src: ["m.c"] }, bins: { tool: { src: ["t.c"] } } } });
  const bin = makeElf({ exports: {} });
  const binReport = checkManifest(bins, {
    target: "n3", sourceKind: "release",
    artifacts: [demoPreload(preloadElf()), artifact("mods/demo/bin/tool", bin)],
  });
  assert.equal(binReport.ok, true, JSON.stringify(binReport.issues));
});

test("built release checks read the archive and scan artifacts for N3 hazards", async () => {
  const manifest = baseManifest();
  const goodSo = preloadElf();
  const zip = await releaseZip(manifest, [{ path: "mods/demo/demo.so", data: goodSo, mode: "0644", label: "lib" }]);
  const good = await checkRelease(zip, { target: "n3" });
  assert.equal(good.ok, true, JSON.stringify(good.issues));
  assert.deepEqual(ruleIds(good), ["check.source-scan-skipped"]);
  assert.equal(good.issues[0].severity, "info");

  const risky = preloadElf({ usb: "/dev/usb-ffs/tgv/ep1", g3: "ZV902Resources_GetBackgroundExternalBitmap" });
  const badZip = await releaseZip(manifest, [{ path: "mods/demo/demo.so", data: risky, mode: "0644", label: "lib" }]);
  const bad = await checkRelease(badZip, { target: "n3" });
  assert.equal(bad.ok, false);
  assert.ok(byRule(bad, "n3.usb-mode").some((i) => i.file === "mods/demo/demo.so"));
  assert.ok(byRule(bad, "n3.g3-symbol").some((i) => i.file === "mods/demo/demo.so"));

  const invalid = await checkRelease(new Uint8Array([1, 2, 3]), { target: "n3" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.issues[0].rule, "release.invalid");
});

test("G2 manifest and built release checks catch USB, G3 symbols and preload hazards", async () => {
  const manifest = baseManifest({ platforms: { zv900: "1.12.0" } });
  const risky = preloadElf({ usb: "/dev/usb-ffs/tgv/ep1", g3: "ZV902Resources_GetBackgroundExternalBitmap" });
  const r = checkManifest(manifest, { target: "g2", artifacts: [demoPreload(risky)] });
  assert.equal(r.ok, false);
  assert.ok(byRule(r, "g2.usb-mode").some((i) => i.file === "mods/demo/demo.so" && i.severity === "error"));
  assert.ok(byRule(r, "g2.g3-symbol").some((i) => i.file === "mods/demo/demo.so" && i.severity === "warning"));

  const pathy = checkManifest(manifest, { target: "g2", artifacts: [demoPreload(preloadElf({ badPath: "/vendor/tinkerglass/current/x", stream: "stream.sock" }))] });
  assert.equal(pathy.ok, false);
  assert.ok(byRule(pathy, "g2.artifact-paths").some((i) => i.severity === "error" && /\/vendor\/tinkerglass/.test(i.message)));
  assert.ok(byRule(pathy, "g2.artifact-paths").some((i) => i.severity === "warning" && /stream\.sock/.test(i.message)));

  const missingExport = checkManifest(manifest, { target: "g2", artifacts: [demoPreload(makeElf({ exports: { tg_mod_init: null } }))] });
  assert.equal(missingExport.ok, false);
  assert.equal(byRule(missingExport, "artifact.preload-symbols").length, 1);

  const zip = await releaseZip(manifest, [{ path: "mods/demo/demo.so", data: preloadElf(), mode: "0644", label: "lib" }]);
  const good = await checkRelease(zip, { target: "g2" });
  assert.equal(good.ok, true, JSON.stringify(good.issues));
  assert.deepEqual(ruleIds(good), ["check.source-scan-skipped"]);
});

test("invalid mod.json is reported as a compatibility issue", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-compat-bad-"));
  try {
    writeFileSync(join(dir, "mod.json"), "{ not json");
    const r = checkModDir(dir, { target: "n3" });
    assert.equal(r.ok, false);
    assert.equal(r.mod, null);
    assert.equal(r.issues[0].rule, "manifest.invalid");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repo optional mods report the expected N3 and G2 findings", () => {
  const template = checkModDir(join(REPO, "mods/template"));
  assert.equal(template.ok, false);
  assert.deepEqual(ruleIds(template), ["manifest.platform-missing"]);

  const background = checkModDir(join(REPO, "mods/background"));
  assert.equal(background.ok, true, JSON.stringify(background.issues));
  assert.deepEqual(ruleIds(background), []);

  const templateG2 = checkModDir(join(REPO, "mods/template"), { target: "g2" });
  assert.equal(templateG2.ok, false);
  assert.ok(byRule(templateG2, "manifest.platform-missing").some((i) => /no "zv900" entry/.test(i.message)));

  for (const dir of discoverModDirs(REPO)) {
    const rel = relative(REPO, dir).split("\\").join("/");
    if (!rel.startsWith("mods/")) continue;
    const raw = JSON.parse(readFileSync(join(dir, "mod.json"), "utf8")) as { platforms?: Record<string, string> };
    const range = raw.platforms?.zv900;
    const r = checkModDir(dir, { target: "g2" });
    if (range === undefined) {
      assert.equal(byRule(r, "manifest.platform-missing").length, 1, rel);
      assert.equal(byRule(r, "g2.range-unverified").length, 0, rel);
    } else {
      assert.equal(byRule(r, "manifest.platform-missing").length, 0, rel);
      assert.equal(byRule(r, "g2.range-unverified").length, range.trim() === "1.12.0" ? 0 : 1, rel);
    }
  }
});
