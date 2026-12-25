import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bundle, BundleMod } from "../src/bundle.ts";
import { authorNames, isAlpha, isExperimental, modMaturity, supportsFirmware, validateManifest } from "../src/mod/manifest.ts";
import { defaultSelection, makePlan, resolveSelection } from "../src/plan.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import { install } from "../src/install.ts";
import { readInstalledModsFrom } from "../src/mod/installed.ts";
import type { TgdStatus } from "../src/tgd.ts";

const mod = (id: string, extra: Record<string, unknown> = {}): BundleMod => ({
  manifest: validateManifest({
    schema: 3, sdk: "^1.0.0", id, name: id, version: "1.0.0",
    platforms: { zv902: "1.0.1600" },
    summary: "test", build: { preload: { src: ["main.c"] } }, ...extra,
  }),
  files: [],
});

function bundle(mods: BundleMod[], version = "0.3.0", sdk = "1.0.0"): Bundle {
  return { meta: { schema: 1, name: "tinkerglass", version, sdk, runtime: { files: [] }, mods },
    files: new Map(), source: "local" };
}

test("schema 3 requires an SDK SemVer range", () => {
  for (const sdk of [undefined, null, "", "not a range", 1])
    assert.throws(() => mod("broken", { sdk }), /sdk/);
  assert.throws(() => mod("broken", { tinkerglass: ">=0.3.0" }), /tinkerglass/);
  assert.equal(mod("valid", { sdk: ">=1.0.0 <2.0.0" }).manifest.schema, 3);
});

test("schema 3 requires platforms mapping platform IDs to SemVer ranges", () => {
  for (const platforms of [
    undefined, null, {}, [], "zv902", [null], { zv902: 1 }, { zv902: "" }, { zv902: "not a range" },
    { "Goggles 3": "1.0.1600" }, { "zv902\n": "1.0.1600" },
  ]) assert.throws(() => mod("broken", { platforms }), /platforms/);
  assert.throws(() => mod("broken", { firmware: ["01.00.1600"] }), /firmware/);
  const m = mod("valid", { platforms: { zv902: ">=1.0.1600 <2.0.0", other: "2.0.1" } }).manifest;
  assert.equal(m.schema === 3 && m.platforms.zv902, ">=1.0.1600 <2.0.0");
});

test("schema 3 platform ranges match the firmware of that platform only", () => {
  const b = bundle([mod("example", { platforms: { zv902: ">=1.0.1600 <2.0.0", other: "2.0.1" } })]);
  for (const version of ["01.00.1600", "01.00.1700"])
    assert.deepEqual(resolveSelection(b, ["example"], version).warnings, []);
  for (const version of ["01.00.1500", "02.00.0001"])
    assert.throws(() => resolveSelection(b, ["example"], version), /not compatible/);
  const { manifest } = b.meta.mods[0];
  assert.ok(supportsFirmware(manifest, "other", "02.00.0001"));
  assert.ok(!supportsFirmware(manifest, "other", "01.00.1600"));
  assert.ok(!supportsFirmware(manifest, "unlisted", "01.00.1600"));
  assert.match(resolveSelection(b, ["example"], null).warnings.join("\n"), /compatibility cannot be checked/);
  const legacy = bundle([mod("legacy", { schema: 2, firmware: ["01.00.1600"] })]);
  assert.match(resolveSelection(legacy, ["legacy"], "01.00.1700").warnings.join("\n"), /was tested on firmware/);
});

test("an enum config field takes 2 to 16 options", () => {
  const enumMod = (n: number) => {
    const options = Array.from({ length: n }, (_, i) => `Option ${i}`);
    return mod("choices", { config: { pick: { type: "enum", label: "Pick", default: options[0], options } } });
  };
  assert.ok(enumMod(16));
  assert.throws(() => enumMod(17), /options/);
  assert.throws(() => enumMod(1), /options/);
});

test("install preflights SDK and firmware before any device operation", async () => {
  let operations = 0;
  const unexpected = async (): Promise<never> => { operations++; throw new Error("unexpected device operation"); };
  const dev = { label: "unused", sh: unexpected, push: unexpected, pull: unexpected };
  const b = bundle([mod("example")]);
  await assert.rejects(install(dev, bundle([mod("example")], "0.3.0", "2.0.0"), { mods: ["example"], bootStart: false }, {
    firmware: firmwareInfo("01.00.1600"), target: "ram", log: () => {},
  }), /requires mod SDK/);
  for (const version of [null, "01.00.1700"]) {
    await assert.rejects(install(dev, b, { mods: ["example"], bootStart: false }, {
      firmware: firmwareInfo(version), target: "ram", log: () => {},
    }), version === null ? /known firmware version/ : /not compatible/);
  }
  assert.equal(operations, 0);
});

test("schema 3 validates structured authors and maturity while accepting legacy metadata", () => {
  const author = { name: "Ada", email: "ada@example.org", github: "https://github.com/ada",
    x: "https://x.example/ada", mastodon: "https://social.example/@ada", website: "https://ada.example", discord: "https://discord.example/ada" };
  const modern = mod("alpha", { authors: [author], maturity: "beta" }).manifest;
  assert.deepEqual(authorNames(modern), ["Ada"]);
  assert.equal(modMaturity(modern), "beta");
  assert.equal(isExperimental(modern), true);
  assert.equal(isAlpha(modern), false);
  assert.equal(isAlpha(mod("alpha", { maturity: "alpha" }).manifest), true);
  const legacy = mod("legacy", { authors: ["Ada"] }).manifest;
  assert.deepEqual(authorNames(legacy), ["Ada"]);
  assert.equal(modMaturity(mod("stable").manifest), "stable");
  for (const extra of [
    { maturity: "experimental" },
    { authors: [null] }, { authors: [{ name: "" }] }, { authors: [{ name: "Ada", email: "bad" }] },
    { authors: [{ name: "Ada", github: "javascript:alert(1)" }] }, { authors: [{ name: "Ada", discord: "https://u:p@example.org" }] },
    { authors: [{ name: "Ada", website: ["https://example.org"] }] },
  ]) assert.throws(() => mod("broken", extra));
});

test("schema 3 rejects experimental and schema 2 retains its legacy behavior", () => {
  for (const extra of [{ experimental: true }, { experimental: false }, { maturity: "alpha", experimental: true }])
    assert.throws(() => mod("legacy", extra), /experimental/);
  const legacy = validateManifest({
    schema: 2, id: "legacy", name: "legacy", version: "1.0.0", summary: "test",
    experimental: true, build: { preload: { src: ["main.c"] } },
  });
  assert.equal(modMaturity(legacy), "alpha");
  assert.equal(isExperimental(legacy), true);
});

test("beta can be selected by default; alpha and end-of-life cannot", () => {
  const mods = ["stable", "alpha", "beta", "eol"].map((maturity) => mod(`mod_${maturity}`, { default: true, maturity }));
  const b = bundle(mods);
  assert.deepEqual(defaultSelection(b), ["mod_stable", "mod_beta"]);
  assert.match(resolveSelection(b, ["mod_eol"], null).warnings.join("\n"), /end-of-life/);
});

test("schema 3 selection validates versions, requirements and conflicts", () => {
  const alpha = mod("alpha", { requires: { beta: "^2.0.0" }, conflicts: { gamma: "<2.0.0" } });
  const beta = mod("beta", { version: "2.0.0" });
  assert.throws(() => resolveSelection(bundle([alpha, beta]), ["alpha"], null), /select it first/);
  assert.doesNotThrow(() => resolveSelection(bundle([alpha, beta], "0.3.0-pr-1"), ["alpha", "beta"], null));
  assert.doesNotThrow(() => resolveSelection(bundle([alpha, beta], "0.4.0"), ["alpha", "beta"], null));
  assert.doesNotThrow(() => resolveSelection(bundle([alpha, beta], "0.3.0", "1.5.0"), ["alpha", "beta"], null));
  assert.throws(() => resolveSelection(bundle([alpha, beta], "0.3.0", "2.0.0"), ["alpha", "beta"], null), /requires mod SDK/);
  assert.throws(() => resolveSelection(bundle([alpha, mod("beta")]), ["alpha", "beta"], null), /requires beta/);
  assert.throws(() => resolveSelection(bundle([alpha, beta, mod("gamma")]), ["alpha", "beta", "gamma"], null), /conflicts with gamma/);
  assert.throws(() => resolveSelection(bundle([alpha, alpha]), ["alpha"], null), /duplicate mod id/);
});

test("schema 2 requirements remain automatic", () => {
  const legacy: BundleMod = {
    manifest: validateManifest({ schema: 2, id: "legacy", name: "legacy", version: "1.0.0", summary: "test",
      requires: ["beta"], build: { preload: { src: ["main.c"] } } }),
    files: [],
  };
  assert.deepEqual(resolveSelection(bundle([legacy, mod("beta")]), ["legacy"], null).mods.map((item) => item.manifest.id),
    ["legacy", "beta"]);
});

test("schema 2 retains legacy versions, authors, defaults and array conflicts", () => {
  const legacy = (id: string, extra: Record<string, unknown> = {}): BundleMod => ({
    manifest: validateManifest({ schema: 2, id, name: id, version: "legacy-1", summary: "test",
      authors: ["Ada <ada@example.org>"], default: true, build: { preload: { src: ["main.c"] } }, ...extra }),
    files: [],
  });
  const alpha = legacy("alpha", { requires: ["beta"], conflicts: ["gamma", "old_name"] });
  const beta = legacy("beta", { experimental: false });
  const gamma = legacy("gamma", { experimental: true });
  const b = bundle([alpha, beta, gamma], "legacy-platform");
  assert.deepEqual(authorNames(alpha.manifest), ["Ada <ada@example.org>"]);
  assert.deepEqual([alpha, beta, gamma].map(({ manifest }) => modMaturity(manifest)), ["stable", "stable", "alpha"]);
  assert.deepEqual(defaultSelection(b), ["alpha", "beta"]);
  assert.deepEqual(resolveSelection(b, ["alpha"], null).mods.map(({ manifest }) => manifest.id), ["alpha", "beta"]);
  assert.throws(() => resolveSelection(b, ["alpha", "gamma"], null), /alpha conflicts with gamma/);
});

/** A bundle with the runtime files a plan needs, and these mods. */
function serviceBundle(mods: BundleMod[]): Bundle {
  const tgdBytes = new TextEncoder().encode("tgd"), rcBytes = new TextEncoder().encode("rc");
  const runtime = {
    files: [
      { path: "bin/tgd", sha256: "a".repeat(64), size: tgdBytes.length, mode: "0755" as const, label: "exec" as const },
      { path: "boot.rc", sha256: "b".repeat(64), size: rcBytes.length, mode: "0644" as const, label: "file" as const },
    ],
  };
  return {
    meta: { schema: 2, name: "tinkerglass", version: "0.4.0", sdk: "1.1.0", runtime, mods },
    files: new Map([["bin/tgd", tgdBytes], ["boot.rc", rcBytes]]),
    source: "local",
  };
}

const serviceCore = (run: string, bins: string[] = [run]): BundleMod => ({
  manifest: validateManifest({
    schema: 2, id: "core.example", name: "Example", version: "1.0.0", summary: "example",
    build: { bins: Object.fromEntries(bins.map((b) => [b, { src: ["example.c"] }])) },
    service: { run },
  }),
  files: [],
});

test("core and mod service declarations validate build.bins and emit service lines in index", async () => {
  assert.throws(
    () => mod("bad_svc", { build: { bins: { helper: { src: ["a.c"] } } }, service: { run: "missing" } }),
    /service runs unknown binary/,
  );
  const svcMod = mod("demo_svc", { build: { bins: { demo_svc: { src: ["main.c"] } } }, service: { run: "demo_svc" } });
  const plan = await makePlan(serviceBundle([serviceCore("tinkerglass_example"), svcMod]), { mods: ["demo_svc"], bootStart: false }, "01.00.1600");
  assert.match(plan.index, /^service core\.example core\/bin\/tinkerglass_example$/m);
  assert.match(plan.index, /^service demo_svc mods\/demo_svc\/bin\/demo_svc$/m);
});

test("a selection with more services than the goggles supervise is refused before anything is installed", async () => {
  const mods = Array.from({ length: device.limits.max_services + 1 }, (_, i) =>
    mod(`svc${i}`, { build: { bins: { [`svc${i}`]: { src: ["main.c"] } } }, service: { run: `svc${i}` } }));
  await assert.rejects(makePlan(serviceBundle(mods), { mods: mods.map((m) => m.manifest.id), bootStart: false }, "01.00.1600"),
    /supervise \d+ at most/);
});

test("changing which staged program a service runs changes the install id", async () => {
  const one = await makePlan(serviceBundle([serviceCore("first", ["first", "second"])]), { mods: [], bootStart: false }, "01.00.1600");
  const two = await makePlan(serviceBundle([serviceCore("second", ["first", "second"])]), { mods: [], bootStart: false }, "01.00.1600");
  assert.notEqual(one.dir, two.dir);
  // without services the id is what it always was: the staged files only
  const plain = await makePlan(serviceBundle([]), { mods: [], bootStart: false }, "01.00.1600");
  assert.match(plain.index, /^id [0-9a-f]{8}$/m);
  assert.doesNotMatch(plain.index, /^service /m);
});

test("the host reads back an installed index that has service lines", async () => {
  const plan = await makePlan(serviceBundle([serviceCore("tinkerglass_example")]), { mods: [], bootStart: false }, "01.00.1600");
  assert.match(plan.index, /^service /m);
  const mods = plan.mods.map((m) => ({ id: m.manifest.id, version: m.manifest.version, kind: "core" as const }));
  const status = { ok: true, installed: true, dir: plan.dir, version: plan.version, mods } as unknown as TgdStatus;
  const installed = await readInstalledModsFrom(async () => status, async (path) => {
    assert.equal(path, `${device.paths.vendor_root}/${plan.dir}/${device.files.index}`);
    return plan.index;
  });
  assert.equal(installed?.dir, plan.dir);
});
