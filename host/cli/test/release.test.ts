// What an installed copy (no checkout to build from) fetches: its own version's GitHub release,
// a public asset, against a fake fetch that serves a release zip.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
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
  const b = await releaseBundle("0.5.0", REPO, f.get);
  assert.equal(b.meta.version, "0.5.0");
  assert.equal(b.source, "official");
  assert.deepEqual(f.urls, [`https://github.com/${REPO}/releases/download/v0.5.0/tinkerglass-0.5.0.zip`]);
});

test("a release of another repository is not marked official", async () => {
  const f = fakeFetch(releaseZip("0.5.0"));
  assert.equal((await releaseBundle("0.5.0", "someone/fork", f.get)).source, "local");
  assert.match(f.urls[0], /^https:\/\/github\.com\/someone\/fork\/releases\//);
});

test("a release whose bundle is of another version than its tag is refused", async () => {
  const f = fakeFetch(releaseZip("0.5.0-dev-abc12345"));
  await assert.rejects(releaseBundle("0.5.0", REPO, f.get), /holds a bundle of 0\.5\.0-dev-abc12345/);
  await assert.rejects(releaseSite("0.5.0", REPO, f.get), /holds a bundle of 0\.5\.0-dev-abc12345/);
});

test("a version without a release says so, with the URL and the status", async () => {
  await assert.rejects(releaseBundle("0.9.9", REPO, fakeFetch().get),
    /no release v0\.9\.9 with tinkerglass-0\.9\.9\.zip in tinkerglass-org\/tinkerglass \(HTTP 404: https:\/\/github\.com\/.*v0\.9\.9\/tinkerglass-0\.9\.9\.zip\)/);
});

test("the site comes out of the release's site/ folder only", async () => {
  const f = fakeFetch(releaseZip("0.5.0", { "site/index.html": strToU8("<h1>site</h1>"), "site/bundle/tinkerglass.zip": bundle("0.5.0") }));
  const { dir, site } = await releaseSite("0.5.0", REPO, f.get);
  try {
    assert.equal(readFileSync(join(site, "index.html"), "utf8"), "<h1>site</h1>");
    assert.ok(existsSync(join(site, "bundle/tinkerglass.zip")));
    assert.ok(!existsSync(join(site, "serve.mjs")) && !existsSync(join(site, "bundle.json")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a release without a site, or with an entry escaping site/, is refused", async () => {
  await assert.rejects(releaseSite("0.5.0", REPO, fakeFetch(releaseZip("0.5.0", {})).get), /has no site\//);
  await assert.rejects(releaseSite("0.5.0", REPO, fakeFetch(releaseZip("0.5.0", { "site/../../evil": strToU8("x") })).get), /outside site\//);
});
