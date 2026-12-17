// What an installed copy (no checkout to build from) fetches: its own version's GitHub release,
// against a fake `gh` that serves a release zip from disk.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { strToU8, unzipSync, zipSync } from "fflate";
import { BUNDLE_SCHEMA, writeBundle } from "../../core/src/bundle.ts";
import { device } from "../../core/src/contract.ts";
import { releaseBundle, releaseSite } from "../src/release.ts";

const posix = { skip: process.platform === "win32" };
const REPO = ["-R", "tinkerglass-org/tinkerglass"];
const work = mkdtempSync(join(tmpdir(), "tg-release-test-"));
after(() => rmSync(work, { recursive: true, force: true }));

const bundle = (version: string) =>
  writeBundle({ schema: BUNDLE_SCHEMA, name: "tinkerglass", version, sdk: device.sdk, runtime: { files: [] }, mods: [] }, new Map());

/** A release zip as pack-release.mjs writes it: the bundle plus site/, a server and a README. */
function releaseZip(version: string, extra: Record<string, Uint8Array> = { "site/index.html": strToU8("<h1>site</h1>") }): string {
  const entries = { ...unzipSync(bundle(version)), "serve.mjs": strToU8("// server"), ...extra };
  const file = join(work, `zip-${Math.random().toString(36).slice(2)}.zip`);
  writeFileSync(file, zipSync(entries));
  return file;
}

/** A `gh` (shell script: cheap to spawn) first on PATH that logs its arguments and, for `release download`, copies `zip` to -D as the -p name. */
function fakeGh(zip?: string): { log: () => string[]; restore: () => void } {
  const dir = mkdtempSync(join(work, "gh-"));
  if (zip) symlinkSync(zip, join(dir, "release.zip"));
  writeFileSync(join(dir, "gh"), `#!/bin/sh
D=${JSON.stringify(dir)}
echo "$*" >> "$D/calls"
[ "$1 $2" = "release download" ] || exit 2
[ -f "$D/release.zip" ] || { echo "release not found" >&2; exit 1; }
prev=""; for x in "$@"; do [ "$prev" = -D ] && dest="$x"; [ "$prev" = -p ] && name="$x"; prev="$x"; done
cp "$D/release.zip" "$dest/$name"
`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  return {
    log: () => existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [],
    restore: () => { process.env.PATH = path; },
  };
}

test("the bundle of an installed copy is the release tag of its own version, from the upstream repository", posix, async () => {
  const gh = fakeGh(releaseZip("0.5.0"));
  try {
    const b = await releaseBundle("0.5.0", REPO);
    assert.equal(b.meta.version, "0.5.0");
    assert.equal(b.source, "official");
    const calls = gh.log();
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^release download v0\.5\.0 -R tinkerglass-org\/tinkerglass -p tinkerglass-0\.5\.0\.zip -D /);
  } finally { gh.restore(); }
});

test("a release of another repository is not marked official", posix, async () => {
  const gh = fakeGh(releaseZip("0.5.0"));
  try { assert.equal((await releaseBundle("0.5.0", ["-R", "someone/fork"])).source, "local"); } finally { gh.restore(); }
});

test("a release whose bundle is of another version than its tag is refused", posix, async () => {
  const gh = fakeGh(releaseZip("0.5.0-dev-abc12345"));
  try {
    await assert.rejects(releaseBundle("0.5.0", REPO), /holds a bundle of 0\.5\.0-dev-abc12345/);
    await assert.rejects(releaseSite("0.5.0", REPO), /holds a bundle of 0\.5\.0-dev-abc12345/);
  } finally { gh.restore(); }
});

test("a version without a release says so, with gh's reason", posix, async () => {
  const gh = fakeGh();
  try {
    await assert.rejects(releaseBundle("0.9.9", REPO), /no release v0\.9\.9 with tinkerglass-0\.9\.9\.zip in tinkerglass-org\/tinkerglass: release not found/);
  } finally { gh.restore(); }
});

test("the site comes out of the release's site/ folder only", posix, async () => {
  const gh = fakeGh(releaseZip("0.5.0", { "site/index.html": strToU8("<h1>site</h1>"), "site/bundle/tinkerglass.zip": bundle("0.5.0") }));
  try {
    const { dir, site } = await releaseSite("0.5.0", REPO);
    assert.equal(readFileSync(join(site, "index.html"), "utf8"), "<h1>site</h1>");
    assert.ok(existsSync(join(site, "bundle/tinkerglass.zip")));
    assert.ok(!existsSync(join(site, "serve.mjs")) && !existsSync(join(site, "bundle.json")));
    rmSync(dir, { recursive: true, force: true });
  } finally { gh.restore(); }
});

test("a release without a site, or with an entry escaping site/, is refused", posix, async () => {
  let gh = fakeGh(releaseZip("0.5.0", {}));
  try { await assert.rejects(releaseSite("0.5.0", REPO), /has no site\//); } finally { gh.restore(); }
  gh = fakeGh(releaseZip("0.5.0", { "site/../../evil": strToU8("x") }));
  try { await assert.rejects(releaseSite("0.5.0", REPO), /outside site\//); } finally { gh.restore(); }
});
