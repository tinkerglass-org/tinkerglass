// Which mods a bundle carries (--experimental opts alpha in for both tg web and tg dev build),
// and the version a build gets.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Manifest } from "#core/mod/manifest.ts";
import { compiledManifest, buildVersion, modsForBuild } from "../src/build.ts";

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

const hasGit = spawnSync("git", ["--version"]).status === 0;

test("a build is <version>-dev-<commit> unless TG_VERSION_SUFFIX says otherwise", { skip: !hasGit && "no git" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "tg-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "0.3.0" }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).toString().trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "x");
  const rev = git("rev-parse", "--short", "HEAD");
  const saved = process.env.TG_VERSION_SUFFIX;
  t.after(() => { if (saved === undefined) delete process.env.TG_VERSION_SUFFIX; else process.env.TG_VERSION_SUFFIX = saved; });
  delete process.env.TG_VERSION_SUFFIX;
  assert.equal(buildVersion(root), `0.3.0-dev-${rev}`);
  process.env.TG_VERSION_SUFFIX = "none";
  assert.equal(buildVersion(root), "0.3.0");
  process.env.TG_VERSION_SUFFIX = "pr-7-abcdef1";
  assert.equal(buildVersion(root), "0.3.0-pr-7-abcdef1");
});

test("compiled mod metadata keeps only the selected firmware range", () => {
  const manifest = { schema: 3, platforms: { zv300: "1.0.900", zv902: "1.0.1600" } } as Manifest;
  for (const platform of ["zv300", "zv902"]) {
    const built = compiledManifest(manifest, platform);
    assert.ok(built.schema === 3 && manifest.schema === 3);
    assert.deepEqual(built.platforms, { [platform]: manifest.platforms[platform] });
  }
  assert.throws(() => compiledManifest(manifest, "missing"), /does not support/);
});
