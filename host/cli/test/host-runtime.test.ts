import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync, strToU8, zipSync } from "fflate";
import { sha256Hex } from "../../core/src/bundle.ts";
import { githubModSource } from "../../core/src/mod/source.ts";
import type { ModTrust } from "../../core/src/mod/trust.ts";
import {
  cleanHostCache,
  ensureHostBin,
  ensureHostModule,
  HostRuntime,
  listCachedHostArtifacts,
  runCachedModCli,
} from "../src/host-runtime.ts";

function makeMockFetcher(tag: string, assets: Record<string, Uint8Array>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes(`/releases/tags/${encodeURIComponent(tag)}`)) {
      const list = await Promise.all(Object.entries(assets).map(async ([name, data], i) => ({
        id: i + 1,
        name,
        state: "uploaded",
        size: data.length,
        digest: `sha256:${await sha256Hex(data)}`,
      })));
      return new Response(JSON.stringify({ tag_name: tag, draft: false, prerelease: false, assets: list }), { status: 200 });
    }
    for (const [name, data] of Object.entries(assets)) {
      if (url.endsWith(`/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`)) {
        const res = new Response(data as BodyInit, { status: 200, headers: { "content-length": String(data.length) } });
        Object.defineProperty(res, "url", { value: `https://release-assets.githubusercontent.com/${name}` });
        return res;
      }
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
}

function makeTar(name: string, data: Uint8Array, mode = 0o755): Uint8Array {
  const hdr = new Uint8Array(512);
  const enc = new TextEncoder();
  hdr.set(enc.encode(name), 0);
  hdr.set(enc.encode(mode.toString(8).padStart(7, "0")), 100);
  hdr.set(enc.encode(data.length.toString(8).padStart(11, "0")), 124);
  hdr[156] = 0x30;
  hdr.set(enc.encode("ustar\0"), 257);
  hdr.set(enc.encode("00"), 263);
  const pad = Math.ceil(data.length / 512) * 512;
  const out = new Uint8Array(512 + pad + 1024);
  out.set(hdr, 0);
  out.set(data, 512);
  return out;
}

const source = githubModSource("https://github.com/tinkerglass-org/tinkerglass-mod-example");

test("ensureHostBin enforces trust, extracts zip/tar.gz, caches and prunes old versions", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "tg-host-rt-"));
  try {
    const zip = zipSync({ "app/tool": strToU8("#!/bin/sh\necho hi\n") });
    const bin = { assets: { "linux-x64": { file: "tool-linux-x64.zip", exe: "app/tool" } } };
    const f1 = makeMockFetcher("v1.0.0", { "tool-linux-x64.zip": zip });

    await assert.rejects(
      ensureHostBin({ modId: "example", version: "1.0.0", source, tag: "v1.0.0", bin, cacheDir, platformKey: "linux-x64", fetcher: f1 }),
      /not trusted/,
    );

    const r1 = await ensureHostBin({
      modId: "example", version: "1.0.0", source, tag: "v1.0.0", bin, cacheDir, platformKey: "linux-x64",
      approvedUntrusted: true, fetcher: f1,
    });
    assert.equal(r1.meta.version, "1.0.0");

    const tgz = gzipSync(makeTar("tool", strToU8("#!/bin/sh\necho v2\n")));
    const bin2 = { assets: { "linux-x64": { file: "tool-linux-x64.tar.gz", exe: "tool" } } };
    const f2 = makeMockFetcher("v2.0.0", { "tool-linux-x64.tar.gz": tgz });
    const r2 = await ensureHostBin({
      modId: "example", version: "2.0.0", source, tag: "v2.0.0", bin: bin2, cacheDir, platformKey: "linux-x64",
      approvedUntrusted: true, fetcher: f2,
    });
    assert.equal(r2.meta.version, "2.0.0");

    const cached = listCachedHostArtifacts(cacheDir);
    assert.equal(cached.length, 1);
    assert.equal(cached[0].version, "2.0.0");
    assert.equal(cleanHostCache({ modId: "example", cacheDir }), 1);
    assert.equal(listCachedHostArtifacts(cacheDir).length, 0);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("HostRuntime starts and stops a mock HTTP companion and serves health check", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "tg-host-cmp-"));
  const runtime = new HostRuntime(cacheDir);
  try {
    const script = [
      `#!/usr/bin/env -S node`,
      `import { createServer } from "node:http";`,
      `const port = Number(process.argv[process.argv.indexOf("--port") + 1]);`,
      `createServer((req, res) => { res.end(req.url === "/api/hello" ? "ok" : "page"); }).listen(port, "127.0.0.1");`,
    ].join("\n") + "\n";
    if (process.platform === "win32") return; // shebang test is POSIX-only
    const tgz = gzipSync(makeTar("companion.mjs", strToU8(script), 0o755));
    const bin = {
      name: "mock-companion",
      assets: { [`${process.platform}-${process.arch}`]: { file: "mock.tar.gz", exe: "companion.mjs" } },
      ui: { args: ["--port", "{port}"], health: "/api/hello", embed_path: "/?embed=1" },
    };
    const started = await runtime.startCompanion({
      modId: "mockcmp",
      version: "1.0.0",
      source,
      tag: "v1.0.0",
      bin,
      approvedUntrusted: true,
      fetcher: makeMockFetcher("v1.0.0", { "mock.tar.gz": tgz }),
      healthTimeoutMs: 5000,
    });
    assert.ok(started.port > 0);
    assert.equal(started.embedUrl, `${started.url}/?embed=1`);
    assert.equal(runtime.companionStatus("mockcmp", "1.0.0").state, "running");
    assert.equal(await (await fetch(`${started.url}/api/hello`)).text(), "ok");
    await runtime.stopCompanion("mockcmp");
    assert.equal(runtime.companionStatus("mockcmp", "1.0.0").state, "cached");
    const trust: ModTrust | undefined = runtime.companionStatus("mockcmp", "1.0.0").trust;
    assert.equal(trust?.org, false);
  } finally {
    await runtime.stopAll();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("ensureHostModule caches and executes cli() and rpc methods", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "tg-host-mod-"));
  const runtime = new HostRuntime(cacheDir);
  try {
    const code = strToU8([
      `export const rpc = { ping: async (p, ctx) => ({ echo: p, hasUsb: typeof ctx.getUsbDevices === "function", hasWinUsb: typeof ctx.openWindowsLinkPipe === "function" }) };`,
      `export async function cli(args, ctx) { if (typeof ctx.getUsbDevices !== "function" || typeof ctx.openWindowsLinkPipe !== "function") return 9; return args[0] === "ok" ? 0 : 7; }`,
    ].join("\n") + "\n");
    const modOpts = {
      modId: "castmod",
      version: "0.5.0",
      source,
      tag: "v0.5.0",
      module: { file: "tinkerglass-host.mjs" },
      cacheDir,
      approvedUntrusted: true,
      fetcher: makeMockFetcher("v0.5.0", { "tinkerglass-host.mjs": code }),
    };
    const ensured = await ensureHostModule(modOpts);
    assert.equal(ensured.meta.kind, "module");
    const reply = await runtime.callModuleRpc(modOpts, "ping", { n: 42 }, { modId: "castmod", version: "0.5.0", cacheDir, log() {} });
    assert.deepEqual(reply, { echo: { n: 42 }, hasUsb: true, hasWinUsb: true });
    assert.equal(await runCachedModCli("castmod", ["ok"], cacheDir), 0);
    assert.equal(await runCachedModCli("castmod", ["fail"], cacheDir), 7);
    assert.equal(await runCachedModCli("notcached", [], cacheDir), null);

    // Updating the module to a newer version prunes the older cached version.
    await ensureHostModule({
      ...modOpts,
      version: "0.6.0",
      tag: "v0.6.0",
      fetcher: makeMockFetcher("v0.6.0", { "tinkerglass-host.mjs": code }),
    });
    const castCached = listCachedHostArtifacts(cacheDir).filter((a) => a.modId === "castmod");
    assert.equal(castCached.length, 1);
    assert.equal(castCached[0].version, "0.6.0");
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
