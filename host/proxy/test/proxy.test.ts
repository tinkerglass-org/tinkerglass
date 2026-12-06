import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sha256Hex } from "../../core/src/bundle.ts";
import { validateManifest } from "../../core/src/manifest.ts";
import { writeModRelease, type ModReleaseMeta } from "../../core/src/mod-release.ts";
import { createProxy, type ProxyOptions } from "../src/proxy.ts";
import { serveProxy } from "../src/server.ts";

const BASE = "http://proxy.test";

async function archive(version: string, id = "alpha"): Promise<Uint8Array> {
  const data = new TextEncoder().encode(`library ${version}`);
  const path = `mods/${id}/${id}.so`;
  const meta: ModReleaseMeta = {
    schema: 1, sdk: 1,
    manifest: validateManifest({ schema: 3, id, name: id, version, summary: "test", tinkerglass: "^0.1.0", build: { preload: { src: ["main.c"] } } }),
    files: [{ path, size: data.length, sha256: await sha256Hex(data), mode: "0644", label: "lib" }],
  };
  return writeModRelease(meta, new Map([[path, data]]));
}

interface Release { tag: string; id: number; assetId: number; zip: Uint8Array; digest?: boolean; assets?: number; prerelease?: boolean; }

function github(releases: Record<string, Release[]>, calls: { url: string; auth: string | null }[] = []) {
  const state = { down: false, stars: 7, attestations: [] as unknown[], pages: undefined as Record<string, unknown> | undefined };
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get("authorization") });
    if (state.down) return new Response("down", { status: 503 });
    const rel = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/releases\/(latest|tags\/([^/]+))$/.exec(url);
    if (rel) {
      const list = releases[rel[1]];
      const r = rel[2] === "latest" ? list?.at(-1) : list?.find((x) => x.tag === decodeURIComponent(rel[3]));
      if (!r) return new Response("{}", { status: 404 });
      const asset = { id: r.assetId, name: "tinkerglass-mod.zip", state: "uploaded", size: r.zip.length,
        digest: r.digest === false ? null : `sha256:${await sha256Hex(r.zip)}` };
      return Response.json({ id: r.id, tag_name: r.tag, draft: false, prerelease: !!r.prerelease,
        assets: Array.from({ length: r.assets ?? 1 }, () => asset) });
    }
    const asset = /\/releases\/assets\/(\d+)$/.exec(url);
    if (asset) {
      const r = Object.values(releases).flat().find((x) => x.assetId === Number(asset[1]))!;
      return new Response(null, { status: 302, headers: { location: `https://objects.example/${r.assetId}` } });
    }
    const object = /^https:\/\/objects\.example\/(\d+)$/.exec(url);
    if (object) return new Response(Object.values(releases).flat().find((x) => x.assetId === Number(object[1]))!.zip);
    if (/\/repos\/[^/]+\/[^/]+$/.test(url)) return Response.json({ stargazers_count: state.stars });
    if (url.includes("/search/repositories")) return Response.json({ items: Object.keys(releases).map((p) => ({ full_name: p, stargazers_count: 3 })) });
    if (url.includes("/attestations/")) {
      const page = state.pages?.[url];
      if (page) return page as Response;
      return Response.json({ attestations: state.attestations.map((bundle) => ({ bundle })) });
    }
    return new Response("{}", { status: 404 });
  };
  return { fetcher, state, calls };
}

function bundle(digest: string, extra = "") {
  const statement = { _type: "https://in-toto.io/Statement/v1", predicateType: "https://example/p", subject: [{ digest: { sha256: digest } }], extra };
  return {
    mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json", verificationMaterial: { certificate: { rawBytes: "x" } },
    dsseEnvelope: { payloadType: "application/vnd.in-toto+json", payload: Buffer.from(JSON.stringify(statement)).toString("base64"), signatures: [{ sig: "c2ln" }] },
  };
}

async function harness(releases: Record<string, Release[]>, extra: Partial<ProxyOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-"));
  const gh = github(releases);
  const logs: string[] = [];
  let clock = 1_000_000;
  const open = (more: Partial<ProxyOptions> = {}) => createProxy({
    dir, fetch: gh.fetcher, refresh: false, log: (l) => logs.push(l), now: () => clock, env: {}, ...extra, ...more,
  });
  const proxy = open();
  const call = (path: string, init?: RequestInit) => proxy.handle(new Request(`${BASE}${path}`, init));
  return { dir, gh, logs, proxy, call, open, tick: (ms: number) => { clock += ms; },
    done: async () => { await proxy.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const REPO = "/mods/github.com/owner/any-name";

test("serves, counts downloads, handles ETag, HEAD and cache headers", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  try {
    assert.equal((await h.call("/mods/github.com/unknown/repo")).status, 404);
    const latest = await h.call(`${REPO}/-/releases/latest/archive`);
    assert.equal(latest.status, 200);
    assert.equal(latest.headers.get("cache-control"), "no-cache");
    assert.equal(latest.headers.get("x-mod-tag"), "v1.0.0");
    const sha = await sha256Hex(zip);
    assert.equal(latest.headers.get("etag"), `"sha256-${sha}"`);
    assert.equal(latest.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(new Uint8Array(await latest.arrayBuffer()), zip);
    const tagged = await h.call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.match(tagged.headers.get("cache-control")!, /immutable/);
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0/archive`, { headers: { "if-none-match": `"sha256-${sha}"` } })).status, 304);
    const head = await h.call(`${REPO}/-/releases/v1.0.0/archive`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("x-mod-sha256"), sha);
    const mod = await (await h.call(REPO)).json() as { downloads: number; releases: { downloads: number; manifest: { id: string } }[] };
    assert.equal(mod.downloads, 2);
    assert.equal(mod.releases[0].manifest.id, "alpha");
    assert.equal((await h.call("/health")).status, 200);
    assert.equal((await h.call("/mods/", { method: "DELETE" })).status, 405);
    assert.equal((await h.call("/mods", { method: "OPTIONS" })).status, 204);
    assert.equal((await h.call(`${REPO}/-/releases/1.0.0-rc.1/archive`)).status, 400);
    assert.equal((await h.call("/mods/github.com/a%2Fb/c/-/releases/latest/archive")).status, 400);
    assert.equal((await h.call("/mods/github.com/a/b/c")).status, 400);
    assert.equal((await h.call("/mods/example.org/a/b")).status, 404);
  } finally { await h.done(); }
});

test("rejects non-mods and pins release identity", async () => {
  const zip = await archive("1.0.0");
  const releases: Record<string, Release[]> = {
    "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }],
    "owner/bad": [{ tag: "v1.0.0", id: 2, assetId: 12, zip: new Uint8Array([1, 2, 3]) }],
    "owner/pre": [{ tag: "v1.0.0", id: 3, assetId: 13, zip, prerelease: true }],
    "owner/two": [{ tag: "v1.0.0", id: 4, assetId: 14, zip, assets: 2 }],
    "owner/rel": [{ tag: "v1.0.0", id: 5, assetId: 15, zip }],
  };
  const h = await harness(releases);
  try {
    for (const name of ["bad", "pre", "two"])
      assert.equal((await h.call(`/mods/github.com/owner/${name}/-/releases/latest/archive`)).status, 422, name);
    assert.equal((await h.call("/mods")).status, 200);
    assert.deepEqual(((await (await h.call("/mods")).json()) as { mods: unknown[] }).mods, []);
    assert.equal((await h.call(`${REPO}/-/releases/latest/archive`)).status, 200);
    releases["owner/any-name"][0] = { tag: "v1.0.0", id: 1, assetId: 99, zip: await archive("1.0.0", "other") };
    const announced = await h.call(`${REPO}?tag=v1.0.0`, { method: "POST" });
    assert.equal(announced.status, 502);
  } finally { await h.done(); }
});

test("corrupt blob is re-downloaded; forge down serves cache; size limits", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  try {
    await h.call(`${REPO}/-/releases/latest/archive`);
    const sha = await sha256Hex(zip);
    writeFileSync(join(h.dir, "sha256", sha), "garbage");
    const again = await h.call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.deepEqual(new Uint8Array(await again.arrayBuffer()), zip);
    assert.deepEqual(new Uint8Array(readFileSync(join(h.dir, "sha256", sha))), zip);
    h.gh.state.down = true;
    h.tick(301_000);
    assert.equal((await h.call(`${REPO}/-/releases/latest/archive`)).status, 200);
    const small = h.open({ config: { maxArchiveBytes: 10 } });
    assert.equal((await small.handle(new Request(`${BASE}${REPO}/-/releases/v1.0.0/archive`))).status, 413);
    await small.close();
  } finally { await h.done(); }
});

test("latest is reused for 300 s and requests are single-flight; yank; prefix", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] }, {
    prefix: "/api", config: { yanked: [{ source: "https://github.com/owner/any-name", tag: "v1.0.0", reason: "bad" }] },
  });
  try {
    assert.equal((await h.call("/mods")).status, 404);
    const res = await h.call("/api/mods/github.com/owner/any-name/-/releases/latest/archive");
    assert.equal(res.status, 410);
    const listed = await (await h.call("/api/mods/github.com/owner/any-name")).json() as { releases: { yanked?: string }[] };
    assert.equal(listed.releases[0].yanked, "bad");
  } finally { await h.done(); }
  const h2 = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  try {
    const before = h2.gh.calls.length;
    await Promise.all([1, 2, 3].map(() => h2.call(`${REPO}/-/releases/latest/archive`)));
    const first = h2.gh.calls.length - before;
    await h2.call(`${REPO}/-/releases/latest/archive`);
    assert.equal(h2.gh.calls.length - before, first, "reused");
    h2.tick(301_000);
    await h2.call(`${REPO}/-/releases/latest/archive`);
    assert.ok(h2.gh.calls.length - before > first);
  } finally { await h2.done(); }
});

test("attestations: fetch, dedupe, upload rules, persistence", async () => {
  const zip = await archive("1.0.0");
  const sha = await sha256Hex(zip);
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] }, { config: { uploadToken: "secret" } });
  try {
    h.gh.state.attestations = [bundle(sha), bundle(sha)];
    await h.call(`${REPO}/-/releases/latest/archive`);
    const set = await (await h.call(`/attestations/sha256/${sha}`)).json() as { bundles: unknown[]; github: { checkedAt: string } };
    assert.equal(set.bundles.length, 1);
    assert.ok(set.github.checkedAt);
    h.gh.state.attestations = [bundle("0".repeat(64))];
    const mod = await (await h.call(REPO, { method: "POST" })).json() as { releases: { attestations: number }[] };
    assert.equal(mod.releases[0].attestations, 1, "mismatch fails the lookup, keeps bundles");
    const failed = await (await h.call(`/attestations/sha256/${sha}`)).json() as { github: { error?: string } };
    assert.match(failed.github.error!, /subject/);
    const post = (body: unknown, token = "secret") => h.call(`/attestations/sha256/${sha}`, {
      method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    assert.equal((await post(bundle(sha), "nope")).status, 401);
    assert.equal((await post([bundle(sha, "a"), bundle(sha, "b")])).status, 200);
    assert.equal((await post([bundle(sha, "c"), { bad: true }])).status, 422);
    assert.equal((await post(bundle(sha, "a"))).status, 200);
    const final = await (await h.call(`/attestations/sha256/${sha}`)).json() as { bundles: unknown[] };
    assert.equal(final.bundles.length, 3);
    assert.equal((await h.call(`/attestations/sha256/${"1".repeat(64)}`, { method: "POST", headers: { authorization: "Bearer secret" }, body: "{}" })).status, 404);
    await h.proxy.close();
    const reopened = h.open({ config: {} });
    const again = await (await reopened.handle(new Request(`${BASE}/attestations/sha256/${sha}`))).json() as { bundles: unknown[] };
    assert.equal(again.bundles.length, 3);
    assert.equal((await reopened.handle(new Request(`${BASE}/attestations/sha256/${sha}`, { method: "POST", body: "{}" }))).status, 404, "uploads disabled");
    await reopened.close();
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("github tokens go to the forge only; refresh discovers mods and updates stars", async () => {
  const zip = await archive("1.0.0");
  const calls: { url: string; auth: string | null }[] = [];
  const gh = github({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] }, calls);
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-"));
  const proxy = createProxy({ dir, fetch: gh.fetcher, refresh: false, log: () => {}, env: { GITHUB_TOKEN: "tok" } });
  try {
    await proxy.refresh();
    const mods = await (await proxy.handle(new Request(`${BASE}/mods`))).json() as { mods: { stars: number; url: string }[] };
    assert.equal(mods.mods[0].url, "https://github.com/owner/any-name");
    assert.equal(mods.mods[0].stars, 3);
    assert.ok(calls.some((c) => c.url.startsWith("https://objects.example/")));
    for (const c of calls) assert.equal(c.auth, c.url.startsWith("https://api.github.com/") ? "Bearer tok" : null, c.url);
    gh.state.down = true;
    await proxy.refresh();
    assert.equal(((await (await proxy.handle(new Request(`${BASE}/mods`))).json()) as { mods: { stars: number }[] }).mods[0].stars, 3);
  } finally { await proxy.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("server answers over HTTP and shuts down", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-"));
  const running = await serveProxy({ dir, port: 0, refresh: false, log: () => {}, prefix: "/p" });
  try {
    assert.equal(running.url, `http://127.0.0.1:${running.port}/p`);
    const res = await fetch(`${running.url}/health`);
    assert.deepEqual(await res.json(), { status: "ok" });
    assert.equal((await fetch(`http://127.0.0.1:${running.port}/health`)).status, 404);
  } finally { await running.close(); rmSync(dir, { recursive: true, force: true }); }
});
