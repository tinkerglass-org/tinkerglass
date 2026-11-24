// Planner tests, including the round trip TS planner → C index parser (tgd).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildHostTgd } from "../../../device/runtime/tgd/test/hostbuild.ts";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { validateManifest, configText, needsReload, parseConfig, type Manifest } from "../src/manifest.ts";
import { defaultSelection, makePlan, menuText, resolveSelection } from "../src/plan.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TMP = mkdtempSync(join(tmpdir(), "plan-"));
const TGD = join(TMP, "tgd");
before(() => buildHostTgd(REPO, TGD));
after(() => rmSync(TMP, { recursive: true, force: true }));

const enc = (s: string) => new TextEncoder().encode(s);

async function fixture() {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string, data: string, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    files.set(path, enc(data));
    return { path, sha256: await sha256Hex(enc(data)), size: enc(data).length, mode, label } satisfies FileEntry;
  };
  const core = (id: string): Manifest => validateManifest({
    schema: 2, id, name: id, version: "1.0.0", summary: "core", build: { preload: { src: ["x.c"] } },
  });
  const meta: BundleMeta = {
    schema: 1, name: "tinkerglass", version: "0.1.0", sdk: 1,
    runtime: {
      files: [await entry("bin/tgd", "tgd", "exec", "0755"), await entry("lib/loader.so", "loader", "lib"),
        await entry("boot.rc", "boot rc", "file")],
    },
    mods: [
      { manifest: core("core.menu"), files: [await entry("core/menu.so", "menu", "lib")] },
      { manifest: core("core.display"), files: [await entry("core/display.so", "display", "lib")] },
      {
        manifest: validateManifest({
          schema: 2, id: "pcdisplay", name: "PC Display", version: "0.4.0", summary: "s", default: true,
          requires: ["core.display"], build: { bins: { bridge: { src: ["b.c"] } } }, assets: ["assets/icon.rgba"],
          menu: [{ label: "PC Display", subtitle: "monitor", icon: "assets/icon.rgba", run: "bridge", args: ["-b"], priority: 200 }],
        }),
        files: [await entry("mods/pcdisplay/bin/bridge", "bridge", "exec", "0755"),
          await entry("mods/pcdisplay/assets/icon.rgba", "icon", "file")],
      },
      {
        manifest: validateManifest({
          schema: 2, id: "background", name: "Background", version: "2.1.0", summary: "s", default: true,
          build: { preload: { src: ["bg.c"] } }, config: { enabled: { type: "bool", label: "on", default: true } },
        }),
        files: [await entry("mods/background/background.so", "bg", "lib")],
      },
      {
        manifest: validateManifest({
          schema: 2, id: "template", name: "T", version: "1", summary: "s", experimental: true,
          build: { preload: { src: ["t.c"] } },
        }),
        files: [await entry("mods/template/template.so", "t", "lib")],
      },
    ],
  };
  return readBundle(writeBundle(meta, files), "local");
}

test("bundle round trip verifies hashes and rejects tampering", async () => {
  const b = await fixture();
  assert.equal(b.meta.mods.length, 5);
  const zip = writeBundle(b.meta, new Map([...b.files].map(([k, v]) => [k, k === "core/menu.so" ? enc("evil") : v])));
  await assert.rejects(readBundle(zip, "local"), /mismatch/);
});

test("selection adds core modules and requirements; defaults skip experimental mods", async () => {
  const b = await fixture();
  assert.deepEqual(defaultSelection(b).sort(), ["background", "pcdisplay"]);
  const r = resolveSelection(b, ["pcdisplay"], "01.00.1600");
  assert.deepEqual(r.mods.map((m) => m.manifest.id).sort(), ["core.display", "core.menu", "pcdisplay"]);
  assert.throws(() => resolveSelection(b, ["nope"], null), /no mod "nope"/);
});

test("menu file: one line per entry with install-relative paths", async () => {
  const b = await fixture();
  const line = menuText(b.meta.mods).trim();
  assert.equal(line, "pcdisplay.0\t200\tPC Display\tmonitor\tmods/pcdisplay/assets/icon.rgba\tmods/pcdisplay/bin/bridge\t-b");
});

test("plan: loader first, core in fixed order, the boot rc in every version", async () => {
  const b = await fixture();
  const p = await makePlan(b, { mods: ["pcdisplay", "background"], bootStart: false }, "01.00.1600");
  const preload = p.index.split("\n").filter((l) => l.startsWith("preload ")).map((l) => l.slice(8));
  assert.deepEqual(preload, ["lib/loader.so", "core/display.so", "core/menu.so", "mods/background/background.so"]);
  assert.match(p.index, /^boot_rc boot\.rc$/m);
  assert.ok(p.files.some((f) => f.path === "boot.rc"));
  // arming is not part of the plan: the same files, armed or not
  const armed = await makePlan(b, { mods: [], bootStart: true }, null);
  assert.match(armed.index, /^boot_rc boot\.rc$/m);
});

test("tgd accepts the index the planner writes (TS ↔ C contract)", async () => {
  const b = await fixture();
  const p = await makePlan(b, { mods: ["pcdisplay", "background"], bootStart: true }, null);
  const root = mkdtempSync(join(TMP, "root-"));
  const stage = join(root, "data/vendor/tinkerglass/stage");
  for (const f of p.files) {
    mkdirSync(dirname(join(stage, "files", f.path)), { recursive: true });
    writeFileSync(join(stage, "files", f.path), f.data);
  }
  writeFileSync(join(stage, "index"), p.index);
  mkdirSync(join(root, "vendor/etc"), { recursive: true });   // stock, like on the goggles
  const r = spawnSync(TGD, ["commit", "/data/vendor/tinkerglass/stage"], { env: { ...process.env, TG_ROOT: root }, encoding: "utf8" });
  assert.match(r.stdout, /"ok":true/, r.stdout + r.stderr);
  assert.equal(readlinkSync(join(root, "vendor/tinkerglass/current")), p.dir);
});

test("config text round trip", () => {
  const m = validateManifest({
    schema: 2, id: "xy", name: "x", version: "1", summary: "s", build: { preload: { src: ["a.c"] } },
    config: { on: { type: "bool", label: "On", default: true }, mode: { type: "enum", label: "M", default: "a", options: ["a", "b"] } },
  });
  const t = configText(m, { mode: "b" });
  assert.equal(t, "on=1\nmode=b\n");
  assert.deepEqual(parseConfig(m, t), { on: true, mode: "b" });
  assert.throws(() => validateManifest({ ...m, build: {} }), /needs build\.preload .* or build\.bins/);
});

test("live settings: validated, and only a change of a non-live key needs a reload", () => {
  const m = validateManifest({
    schema: 2, id: "xy", name: "x", version: "1", summary: "s", build: { preload: { src: ["a.c"] } },
    config: { on: { type: "bool", label: "On", default: true }, tone: { type: "enum", label: "T", default: "a", options: ["a", "b"], live: true } },
  });
  assert.equal(needsReload(m, ["tone"]), false);
  assert.equal(needsReload(m, ["tone", "on"]), true);
  assert.equal(needsReload(m, ["gone"]), true, "unknown keys are not live");
  const bad = structuredClone(m) as unknown as { config: Record<string, { live: unknown }> };
  bad.config.tone.live = "yes";
  assert.throws(() => validateManifest(bad), /live must be true or false/);
});
