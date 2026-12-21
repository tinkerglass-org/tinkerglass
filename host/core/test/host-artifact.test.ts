import assert from "node:assert/strict";
import { test } from "node:test";
import { strToU8 } from "fflate";
import { sha256Hex } from "../src/bundle.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import {
  expandCompanionArgs,
  fetchGitHubHostAsset,
  hostPlatformKey,
  parsePosixTar,
  resolveHostAsset,
  safeArchivePath,
} from "../src/mod/host-artifact.ts";
import { githubModSource } from "../src/mod/source.ts";

const baseManifest = {
  schema: 3, id: "pcdisplay", name: "PC Display", version: "0.6.0", summary: "PC Display",
  sdk: "^1.6.0", platforms: { zv902: "1.0.1600" },
  build: { bins: { pcdisplay_bridge: { src: ["bridge.c"] } } },
  web: { panel: "web/Panel.svelte" },
};

function makeTar(entries: { name: string; data: Uint8Array; mode?: number; typeFlag?: number }[]): Uint8Array {
  const blocks: Uint8Array[] = [];
  const enc = new TextEncoder();
  for (const e of entries) {
    const hdr = new Uint8Array(512);
    hdr.set(enc.encode(e.name).subarray(0, 100), 0);
    hdr.set(enc.encode((e.mode ?? 0o755).toString(8).padStart(7, "0")), 100);
    hdr.set(enc.encode(e.data.length.toString(8).padStart(11, "0")), 124);
    hdr[156] = e.typeFlag ?? 0x30;
    hdr.set(enc.encode("ustar\0"), 257);
    hdr.set(enc.encode("00"), 263);
    blocks.push(hdr);
    const pad = Math.ceil(e.data.length / 512) * 512;
    const body = new Uint8Array(pad);
    body.set(e.data, 0);
    blocks.push(body);
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((n, b) => n + b.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of blocks) { out.set(b, off); off += b.length; }
  return out;
}

test("manifest validates host.bin and host.module declarations", () => {
  const good = validateManifest({
    ...baseManifest,
    host: {
      bin: {
        name: "eyepiece-pc",
        assets: {
          "linux-x64": { file: "eyepiece-pc-linux-x64.tar.gz", exe: "eyepiece-pc" },
          "win32-x64": { file: "eyepiece-pc-win32-x64.zip", exe: "bin/eyepiece-pc.exe" },
        },
        ui: { args: ["--port", "{port}", "--no-tray"], health: "/api/hello", embed_path: "/?embed=1" },
      },
      module: { file: "tinkerglass-host.mjs" },
    },
  });
  assert.equal(hostPlatformKey("linux", "x64"), "linux-x64");
  assert.equal(hostPlatformKey("freebsd", "x64"), null);
  const resolved = resolveHostAsset(good, "linux-x64");
  assert.equal(resolved.bin?.name, "eyepiece-pc");
  assert.equal(resolved.bin?.asset.file, "eyepiece-pc-linux-x64.tar.gz");
  assert.equal(resolved.module?.file, "tinkerglass-host.mjs");
  assert.equal(resolveHostAsset(good, "darwin-arm64").bin, undefined);

  for (const badHost of [
    {},
    { module: { file: "host.js" } },
    { module: { file: "../host.mjs" } },
    { bin: { assets: {} } },
    { bin: { assets: { "solaris-x64": { file: "a.zip", exe: "a" } } } },
    { bin: { assets: { "linux-x64": { file: "a.zip", exe: "../a" } } } },
    { bin: { assets: { "linux-x64": { file: "a.zip", exe: "a" } }, ui: { args: [], health: "api/hello" } } },
  ]) {
    assert.throws(() => validateManifest({ ...baseManifest, host: badHost }));
  }
});

test("expandCompanionArgs substitutes only port and serial", () => {
  assert.deepEqual(
    expandCompanionArgs(["--port={port}", "--serial", "{serial}"], { port: 4174, serial: "ABC123" }),
    ["--port=4174", "--serial", "ABC123"],
  );
  assert.throws(() => expandCompanionArgs(["{cmd}"], { port: 4174 }), /unknown companion arg placeholder/);
  assert.throws(() => expandCompanionArgs(["--port={port}"], { port: 0 }), /invalid companion port/);
});

test("safeArchivePath rejects traversal, absolute paths, drive letters and backslashes", () => {
  assert.equal(safeArchivePath("./bin/eyepiece-pc"), "bin/eyepiece-pc");
  for (const bad of ["", "/etc/passwd", "../evil", "a/../../evil", "C:evil.exe", "a\\b", "a\0b"]) {
    assert.throws(() => safeArchivePath(bad), /unsafe archive entry path|empty archive entry path/);
  }
});

test("parsePosixTar extracts regular files and rejects symlinks", () => {
  const tar = makeTar([
    { name: "dir/", data: new Uint8Array(), typeFlag: 0x35 },
    { name: "bin/app", data: strToU8("hello"), mode: 0o755 },
  ]);
  const files = parsePosixTar(tar);
  assert.deepEqual([...files.keys()], ["bin/app"]);
  assert.equal(new TextDecoder().decode(files.get("bin/app")!.data), "hello");

  const symlinkTar = makeTar([{ name: "evil", data: new Uint8Array(), typeFlag: 0x32 }]);
  assert.throws(() => parsePosixTar(symlinkTar), /unsupported tar entry type/);
});

test("fetchGitHubHostAsset validates size, sha256, host and attestation lookup", async () => {
  const payload = strToU8("export const ok = true;\n");
  const digest = await sha256Hex(payload);
  const source = githubModSource("https://github.com/tinkerglass-org/tinkerglass-mod-pcdisplay");
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/releases/tags/v0.6.0")) {
      return new Response(JSON.stringify({
        tag_name: "v0.6.0",
        draft: false,
        prerelease: false,
        assets: [{ id: 42, name: "tinkerglass-host.mjs", state: "uploaded", size: payload.length, digest: `sha256:${digest}` }],
      }), { status: 200 });
    }
    if (url.includes("/releases/download/v0.6.0/tinkerglass-host.mjs")) {
      const res = new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
      Object.defineProperty(res, "url", { value: "https://release-assets.githubusercontent.com/asset/42" });
      return res;
    }
    if (url.includes("/attestations/sha256:")) return new Response("{}", { status: 404 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const r = await fetchGitHubHostAsset({
    source, tag: "v0.6.0", assetName: "tinkerglass-host.mjs", maxBytes: 4096, fetcher: mockFetch,
  });
  assert.equal(r.sha256, digest);
  assert.equal(r.assetId, 42);
  assert.equal(r.trust.org, false);
  assert.equal(r.trust.maintainer, false);

  const evilFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/releases/tags/")) return mockFetch(input);
    const res = new Response(payload, { status: 200 });
    Object.defineProperty(res, "url", { value: "https://evil.example/file" });
    return res;
  }) as typeof fetch;
  await assert.rejects(
    fetchGitHubHostAsset({ source, tag: "v0.6.0", assetName: "tinkerglass-host.mjs", maxBytes: 4096, fetcher: evilFetch }),
    /unexpected GitHub release download host/,
  );
});
