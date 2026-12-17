// What an installed copy (no checkout to build from) fetches: its own version's GitHub release,
// a public asset, against a fake fetch that serves a release zip.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { strToU8, unzipSync, zipSync } from "fflate";
import { BUNDLE_SCHEMA, writeBundle } from "../../core/src/bundle.ts";
import { device } from "../../core/src/contract.ts";
import { releaseBundle, releaseSite } from "../src/release.ts";

const REPO = "tinkerglass-org/tinkerglass";

const bundle = (version: string) =>
  writeBundle({ schema: BUNDLE_SCHEMA, name: "tinkerglass", version, sdk: device.sdk, runtime: { files: [] }, mods: [] }, new Map());

/** A release zip as pack-release.mjs writes it: the bundle plus site/, a server and a README. */
function releaseZip(version: string, extra: Record<string, Uint8Array> = { "site/index.html": strToU8("<h1>site</h1>") }): Uint8Array {
  return zipSync({ ...unzipSync(bundle(version)), "serve.mjs": strToU8("// server"), ...extra });
}

/** A fetch that answers with `zip` (or 404 without one) and records the URLs. */
function fakeFetch(zip?: Uint8Array): { get: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const get = (async (url: string) => {
    urls.push(url);
    return zip ? new Response(zip as BodyInit) : new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;
  return { get, urls };
}

test("the bundle of an installed copy is the release asset of its own version, from the upstream repository", async () => {
  const f = fakeFetch(releaseZip("0.5.0"));
  const b = await releaseBundle("0.5.0", REPO, { get: f.get });
  assert.equal(b.meta.version, "0.5.0");
  assert.equal(b.source, "official");
  assert.deepEqual(f.urls, [`https://github.com/${REPO}/releases/download/v0.5.0/tinkerglass-0.5.0.zip`]);
});

test("a release of another repository is not marked official", async () => {
  const f = fakeFetch(releaseZip("0.5.0"));
  assert.equal((await releaseBundle("0.5.0", "someone/fork", { get: f.get })).source, "local");
  assert.match(f.urls[0], /^https:\/\/github\.com\/someone\/fork\/releases\//);
});

test("a release whose bundle is of another version than its tag is refused", async () => {
  const f = fakeFetch(releaseZip("0.5.0-dev-abc12345"));
  await assert.rejects(releaseBundle("0.5.0", REPO, { get: f.get }), /holds a bundle of 0\.5\.0-dev-abc12345/);
  await assert.rejects(releaseSite("0.5.0", REPO, { get: f.get }), /holds a bundle of 0\.5\.0-dev-abc12345/);
});

test("a version without a release, and no usable CI build, says so with both reasons", async () => {
  const gh = () => { throw new Error("gh not found (https://cli.github.com)"); };
  await assert.rejects(releaseBundle("0.9.9", REPO, { get: fakeFetch().get, gh }),
    /no release v0\.9\.9 with tinkerglass-0\.9\.9\.zip in tinkerglass-org\/tinkerglass \(HTTP 404: https:\/\/github\.com\/.*v0\.9\.9\/tinkerglass-0\.9\.9\.zip\); nor could the latest CI build of main be used: gh not found/);
});

test("a published release without the asset is an error, not a reason to switch to a CI build", async () => {
  const get = (async (url: string) => new Response("", { status: url.includes("/releases/tag/") ? 200 : 404 })) as unknown as typeof fetch;
  await assert.rejects(releaseBundle("0.5.0", REPO, { get, gh: () => assert.fail("no fallback") }), /release v0\.5\.0 of tinkerglass-org\/tinkerglass exists but has no tinkerglass-0\.5\.0\.zip/);
  await assert.rejects(releaseSite("0.5.0", REPO, { get, gh: () => assert.fail("no fallback") }), /exists but has no/);
});

test("another failure than a missing release is not papered over with a CI build", async () => {
  const get = (async () => new Response("", { status: 500 })) as unknown as typeof fetch;
  await assert.rejects(releaseBundle("0.5.0", REPO, { get, gh: () => assert.fail("no fallback") }), /HTTP 500/);
});

/** A `gh` that lists one successful run and downloads `artifact` ("bundle": a zip; "site": a site folder) into -D. */
function fakeGh(files: Record<string, Uint8Array>): { gh: (args: string[]) => string; calls: string[] } {
  const calls: string[] = [];
  const gh = (args: string[]) => {
    calls.push(args.join(" "));
    if (args[0] === "run" && args[1] === "list") return JSON.stringify([{ databaseId: 77, headSha: "c".repeat(40) }]);
    const dest = args[args.indexOf("-D") + 1];
    for (const [path, data] of Object.entries(files)) {
      mkdirSync(join(dest, path, ".."), { recursive: true });
      writeFileSync(join(dest, path), data);
    }
    return "";
  };
  return { gh, calls };
}

test("without a release the latest successful CI bundle of main is used, with a warning", async () => {
  const g = fakeGh({ "tinkerglass-0.5.0-dev-cccccccc.zip": bundle("0.5.0-dev-cccccccc") });
  const warnings: string[] = [];
  const b = await releaseBundle("0.5.0", REPO, { get: fakeFetch().get, gh: g.gh, warn: (w) => warnings.push(w) });
  assert.equal(b.meta.version, "0.5.0-dev-cccccccc");
  assert.equal(b.source, "preview");
  assert.match(g.calls[0], /^run list -R tinkerglass-org\/tinkerglass --workflow ci\.yml --branch main --event push --status success --limit 1 /);
  assert.match(g.calls[1], /^run download 77 -R tinkerglass-org\/tinkerglass -n bundle -D /);
  assert.deepEqual(warnings, ["warning: no release v0.5.0 in tinkerglass-org/tinkerglass; using the latest successful CI build of main instead (cccccccc, version 0.5.0-dev-cccccccc), which may not match this tg"]);
});

test("without a release the site of the latest CI build of main is used, with a warning", async () => {
  const g = fakeGh({ "index.html": strToU8("<h1>ci site</h1>"), "bundle/tinkerglass.zip": bundle("0.5.0-dev-cccccccc") });
  const warnings: string[] = [];
  const r = await releaseSite("0.5.0", REPO, { get: fakeFetch().get, gh: g.gh, warn: (w) => warnings.push(w) });
  try {
    assert.equal(readFileSync(join(r.site, "index.html"), "utf8"), "<h1>ci site</h1>");
    assert.equal(r.from, "the latest CI build of main (cccccccc)");
    assert.match(g.calls[1], / -n site -D /);
    assert.equal(warnings.length, 1);
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
});

test("a CI run without any successful build is an error naming the missing release too", async () => {
  const gh = () => "[]";
  await assert.rejects(releaseBundle("0.5.0", REPO, { get: fakeFetch().get, gh }), /no release v0\.5\.0.*nor could the latest CI build of main be used: no successful CI run on main/);
});

test("the site comes out of the release's site/ folder only", async () => {
  const f = fakeFetch(releaseZip("0.5.0", { "site/index.html": strToU8("<h1>site</h1>"), "site/bundle/tinkerglass.zip": bundle("0.5.0") }));
  const { dir, site } = await releaseSite("0.5.0", REPO, { get: f.get });
  try {
    assert.equal(readFileSync(join(site, "index.html"), "utf8"), "<h1>site</h1>");
    assert.ok(existsSync(join(site, "bundle/tinkerglass.zip")));
    assert.ok(!existsSync(join(site, "serve.mjs")) && !existsSync(join(site, "bundle.json")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a release without a site, or with an entry escaping site/, is refused", async () => {
  await assert.rejects(releaseSite("0.5.0", REPO, { get: fakeFetch(releaseZip("0.5.0", {})).get }), /has no site\//);
  await assert.rejects(releaseSite("0.5.0", REPO, { get: fakeFetch(releaseZip("0.5.0", { "site/../../evil": strToU8("x") })).get }), /outside site\//);
});
