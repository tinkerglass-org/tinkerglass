// Which mods a bundle carries: --experimental opts alpha in for both tg web and tg dev build.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Manifest } from "#core/mod/manifest.ts";
import { modsForBuild } from "../src/build.ts";

const mod = (id: string, experimental = false) =>
  ({ dir: id, manifest: { id, experimental } as Manifest });
const ids = (mods: { manifest: Manifest }[]) => mods.map((m) => m.manifest.id);

const mods = [mod("core.menu"), mod("background"), mod("osdfont", true)];

test("a release build leaves alpha mods out", () => {
  assert.deepEqual(ids(modsForBuild(mods)), ["core.menu", "background"]);
});

test("--experimental adds alpha mods", () => {
  assert.deepEqual(ids(modsForBuild(mods, { experimental: true })), ["core.menu", "background", "osdfont"]);
});

test("--only=<experimental id> implies it and drops the other optional mods", () => {
  assert.deepEqual(ids(modsForBuild(mods, { only: ["osdfont"] })), ["core.menu", "osdfont"]);
});

test("--only=<other mod> still leaves the experimental one out", () => {
  assert.deepEqual(ids(modsForBuild(mods, { only: ["background"] })), ["core.menu", "background"]);
});

test("schema-3 beta is included by default; --experimental adds alpha", () => {
  const modern = ["stable", "alpha", "beta", "eol"].map((maturity) =>
    ({ dir: maturity, manifest: { schema: 3, id: maturity, maturity } as Manifest }));
  assert.deepEqual(ids(modsForBuild(modern)), ["stable", "beta", "eol"]);
  assert.deepEqual(ids(modsForBuild(modern, { experimental: true })), ["stable", "alpha", "beta", "eol"]);
});

test("a carried mod brings what it requires, experimental or not named by --only", () => {
  const all = [...mods, { dir: "net", manifest: { id: "net", experimental: true } as Manifest },
    { dir: "cast", manifest: { id: "cast", experimental: true, requires: ["net"] } as Manifest }];
  assert.deepEqual(ids(modsForBuild(all, { only: ["cast"] })), ["core.menu", "net", "cast"]);
  assert.deepEqual(ids(modsForBuild(all)), ["core.menu", "background"]);
});
