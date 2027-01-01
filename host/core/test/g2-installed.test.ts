// The installed mods, their panels and settings as read back from the data layout (Goggles 2).
import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256Hex, type Bundle, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import { composeLocalMods, readLocalModRelease, type LocalModRelease } from "../src/mod/compose.ts";
import { installedPath, readInstalledLocalMod, readInstalledModsFrom, readInstalledPanel } from "../src/mod/installed.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { writeModRelease } from "../src/mod/release.ts";
import { makePlan } from "../src/plan.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const entry = async (path: string, data: string, label: FileEntry["label"], mode: FileEntry["mode"] = "0644"): Promise<FileEntry> =>
  ({ path, size: enc(data).length, sha256: await sha256Hex(enc(data)), mode, label });

async function platformBundle(): Promise<Bundle> {
  const data: [string, FileEntry["label"], FileEntry["mode"]][] = [
    ["bin/tgd", "exec", "0755"], ["bin/tg-usbd", "exec", "0755"], ["lib/loader.so", "lib", "0644"],
    ["lib/bootstrap.so", "lib", "0644"], ["boot.rc", "file", "0644"],
  ];
  const files = await Promise.all(data.map(([path, label, mode]) => entry(path, path, label, mode)));
  return { source: "local", files: new Map(data.map(([path]) => [path, enc(path)])),
    meta: { schema: 2, name: "tinkerglass", version: "0.5.0", sdk: device.sdk, runtime: { files }, mods: [] } };
}

/** A mod with every kind of file: preload, executable, asset and panel. */
async function localMod(): Promise<LocalModRelease> {
  const native: [string, FileEntry["label"], FileEntry["mode"]][] = [
    ["mods/alpha/alpha.so", "lib", "0644"], ["mods/alpha/bin/view", "exec", "0755"], ["mods/alpha/assets/a.jpg", "file", "0644"],
  ];
  const html = "<!doctype html><title>alpha</title>";
  const { sha256, size } = await entry("index.html", html, "file");
  return readLocalModRelease(writeModRelease({
    schema: 1, sdk: device.sdk,
    manifest: validateManifest({
      schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test", sdk: "^1.0.0", platforms: { zv300: "1.0.900" },
      assets: ["assets/*.jpg"], web: { panel: "web/Panel.svelte" },
      build: { preload: { src: ["main.c"] }, bins: { view: { src: ["view.c"] } } },
      config: { picture: { type: "enum", label: "Picture", default: "one", options: ["one", "two"], live: true } },
    }),
    files: await Promise.all(native.map(([path, label, mode]) => entry(path, path, label, mode))),
    panel: { entry: "index.html", files: [{ path: "index.html", size, sha256 }] },
  }, new Map(native.map(([path]) => [path, enc(path)])), new Map([["index.html", enc(html)]])));
}

test("the installed mods, a panel and a whole local mod are read back from the data-only root", async () => {
  const g2 = firmwareInfo("01.12.0000", "zv900");
  const platform = await platformBundle(), mod = await localMod();
  const composed = await composeLocalMods(platform, [mod]);
  const bundle = {
    ...composed,
    meta: {
      ...composed.meta, platform: "zv900",
      mods: composed.meta.mods.map((m) => m.manifest.id === "alpha"
        ? { ...m, manifest: { ...m.manifest, platforms: { zv300: "1.0.900", zv900: "1.12.0" } } } : m),
    },
  };
  const plan = await makePlan(bundle, { mods: ["alpha"], bootStart: false }, g2.version, g2.platform);
  const root = `${device.paths.data_root}/${plan.dir}`;
  const files = new Map<string, Uint8Array>(plan.files.map((f) => [`${root}/${f.path}`, f.data]));
  files.set(`${root}/${device.files.index}`, enc(plan.index));
  const status = {
    installed: true, dir: plan.dir, version: plan.version,
    mods: plan.mods.map((m) => ({ id: m.manifest.id, version: m.manifest.version,
      kind: m.manifest.id.startsWith("core.") ? "core" : "mod" })),
  };
  const snapshot = await readInstalledModsFrom(async () => status as never, async (path) => {
    const bytes = files.get(path);
    if (!bytes) throw new Error(`missing ${path}`);
    return new TextDecoder().decode(bytes);
  }, device.paths.data_root);
  assert.ok(snapshot);
  assert.equal(snapshot.rootBase, "/data/tinkerglass");
  assert.equal(installedPath(snapshot, "mods/alpha/alpha.so"), `${root}/mods/alpha/alpha.so`);
  const read = async (path: string) => files.get(path) ?? null;
  const panel = await readInstalledPanel(snapshot, snapshot.mods[0], read);
  assert.match(new TextDecoder().decode(panel.files.get(panel.entry)), /<title>alpha/);
  assert.equal((await readInstalledLocalMod(snapshot, snapshot.mods[0], read)).sha256, mod.sha256);
});
