import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256Hex } from "#core/bundle.ts";
import { device } from "#core/contract.ts";
import { menuIconPng, menuIconPath, MAX_MENU_ICON_BYTES } from "#core/mod/icon.ts";
import type { InstalledMods } from "#core/mod/installed.ts";
import type { Manifest } from "#core/mod/manifest.ts";
import { modIcon } from "../src/lib/mod-icons.ts";
import { readPng } from "./checks.ts";

const icon = "assets/menu.rgba";
const manifest: Manifest = {
  schema: 3, id: "third_party", name: "Example", summary: "Test", version: "1.0.0",
  sdk: "^1.0.0", platforms: { zv300: "^1.0.0" },
  menu: [{ label: "No icon", run: "show" }, { label: "Show", run: "show", icon }],
};
const path = `mods/${manifest.id}/${icon}`;
const bytes = Uint8Array.of(78, 67, 48, 49, 2, 0, 0, 0, 1, 0, 0, 0, 255, 0, 0, 128, 0, 255, 0, 255);

test("local builds and install reviews display the mod's pixels, including transparency", async () => {
  assert.equal(menuIconPath(manifest), path);
  const view = Uint8Array.of(42, ...bytes).subarray(1);
  const png = await modIcon(manifest, { files: new Map([[path, view]]) });
  assert.ok(png instanceof Uint8Array);
  assert.deepEqual(readPng(png), { w: 2, h: 1, rgba: bytes.slice(12) });
  assert.equal(await modIcon(manifest, { files: new Map() }), undefined);
  assert.equal(menuIconPath({ ...manifest, id: "analog", menu: [] }), undefined);
  for (const invalid of ["../icon", "assets/../../other", "/assets/icon", "https://example.org/a.svg"])
    assert.equal(menuIconPath({ ...manifest, menu: [{ label: "Show", run: "show", icon: invalid }] }), undefined);
});

test("only complete NC01 images within the menu dimensions produce a PNG", () => {
  for (const bad of [bytes.slice(0, 8), bytes.slice(0, -1), Uint8Array.of(...bytes, 1),
    new TextEncoder().encode("<svg onload='x()'/>"), new Uint8Array(MAX_MENU_ICON_BYTES + 1)])
    assert.equal(menuIconPng(bad), undefined);
  for (const dimension of [4, 8]) {
    for (const value of [0, device.limits.menu_icon_px + 1, 0xffffffff]) {
      const bad = bytes.slice();
      new DataView(bad.buffer).setUint32(dimension, value, true);
      assert.equal(menuIconPng(bad), undefined);
    }
  }
});

test("installed icons read one bounded, indexed file per snapshot and verify its hash", async () => {
  const file = { path, sha256: await sha256Hex(bytes), size: bytes.length, label: "file" as const, mode: "0644" as const };
  const snapshot = (): InstalledMods => ({
    dir: "current", version: "1.0.0",
    mods: [{ id: manifest.id, version: manifest.version, release: null,
      local: { sha256: "a".repeat(64), meta: { schema: 1, sdk: "1.0.0", manifest, files: [{ ...file }] } } }],
  });
  let reads = 0;
  const read = async (target: string, limit: number) => {
    reads++;
    assert.equal(target, `${device.paths.vendor_root}/current/${path}`);
    assert.equal(limit, bytes.length + 1);
    return bytes;
  };
  const current = snapshot();
  const both = await Promise.all([modIcon(manifest, current, read), modIcon(manifest, current, read)]);
  assert.deepEqual(both, [menuIconPng(bytes), menuIconPng(bytes)]);
  assert.equal(reads, 1);
  const invalid = snapshot();
  for (const size of [NaN, 11, 12.5, MAX_MENU_ICON_BYTES + 1]) {
    invalid.mods[0].local!.meta.files[0].size = size;
    assert.equal(await modIcon(manifest, invalid, read), undefined);
  }
  invalid.mods[0].local!.meta.files = [];
  assert.equal(await modIcon(manifest, invalid, read), undefined);
  assert.equal(reads, 1);
  assert.equal(await modIcon(manifest, snapshot(), async () => bytes.slice().fill(0, 12)), undefined);
  assert.equal(await modIcon(manifest, snapshot(), async () => { throw new Error("offline"); }), undefined);
});
