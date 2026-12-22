import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { strToU8, zipSync } from "fflate";
import { sha256Hex } from "../../core/src/bundle.ts";
import { HostRuntime } from "../../cli/src/host-runtime.ts";
import { DesktopBridgeController } from "../src/bridge.ts";
import { extractCliArgs, posixTgShim, windowsTgShim } from "../src/cli-shim.ts";
import { applySiteUpdate, checkSiteUpdate, resolveActiveSite, SITE_ARCHIVE_NAME } from "../src/site-cache.ts";

test("cli shims launch dist/tg.js via ELECTRON_RUN_AS_NODE=1", () => {
  const sh = posixTgShim("../tinkerglass", "../resources/app/dist/tg.js");
  assert.match(sh, /ELECTRON_RUN_AS_NODE=1 exec "\$DIR\/\.\.\/tinkerglass" "\$DIR\/\.\.\/resources\/app\/dist\/tg\.js" "\$@"/);
  const cmd = windowsTgShim();
  assert.match(cmd, /set ELECTRON_RUN_AS_NODE=1/);
  assert.match(cmd, /resources\\app\\dist\\tg\.js/);
});

test("extractCliArgs separates direct CLI invocations from GUI launches", () => {
  assert.equal(extractCliArgs(["tinkerglass"], false), null);
  assert.equal(extractCliArgs(["electron", "out/desktop/app"], true), null);
  assert.equal(extractCliArgs(["tinkerglass", "-psn_0_12345", "--no-sandbox"], false), null);
  assert.equal(extractCliArgs(["tinkerglass", "status", "--gui"], false), null);
  assert.deepEqual(extractCliArgs(["tinkerglass", "status", "--json"], false), ["status", "--json"]);
  assert.deepEqual(extractCliArgs(["electron", "out/desktop/app", "--no-sandbox", "screencast", "--help"], true), ["screencast", "--help"]);
});

test("site cache falls back to bundled dir, rejects unattested updates and promotes valid ones", async () => {
  const root = mkdtempSync(join(tmpdir(), "tg-site-cache-"));
  try {
    const bundled = join(root, "bundled");
    const cache = join(root, "cache");
    mkdirSync(join(bundled, "bundle"), { recursive: true });
    writeFileSync(join(bundled, "index.html"), "<html>bundled</html>");
    writeFileSync(join(bundled, "bundle/tinkerglass.zip"), "zip");

    assert.equal(resolveActiveSite(bundled, cache).usingCache, false);
    assert.equal(resolveActiveSite(bundled, cache).activeDir, bundled);

    const zip = zipSync({
      "index.html": strToU8("<html>v2</html>"),
      "bundle/tinkerglass.zip": strToU8("zip-v2"),
    });
    const digest = await sha256Hex(zip);
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/releases/latest")) {
        return new Response(JSON.stringify({
          tag_name: "v9.9.9",
          draft: false,
          prerelease: false,
          assets: [{ id: 1, name: SITE_ARCHIVE_NAME, state: "uploaded", size: zip.length, digest: `sha256:${digest}` }],
        }), { status: 200 });
      }
      if (url.includes(`/releases/tags/`)) {
        return new Response(JSON.stringify({
          tag_name: "v9.9.9",
          draft: false,
          prerelease: false,
          assets: [{ id: 1, name: SITE_ARCHIVE_NAME, state: "uploaded", size: zip.length, digest: `sha256:${digest}` }],
        }), { status: 200 });
      }
      if (url.includes(`/releases/download/v9.9.9/${SITE_ARCHIVE_NAME}`)) {
        const res = new Response(zip as BodyInit, { status: 200, headers: { "content-length": String(zip.length) } });
        Object.defineProperty(res, "url", { value: `https://release-assets.githubusercontent.com/${SITE_ARCHIVE_NAME}` });
        return res;
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    // Without Sigstore org attestation, auto-update MUST refuse.
    const rejected = await checkSiteUpdate({ currentVersion: "0.5.0", cacheDir: cache, fetcher: mockFetch });
    assert.equal(rejected.available, false);
    assert.match(rejected.error ?? "", /not attested/);
    assert.equal(applySiteUpdate(cache), null);

    // Promoting a pre-staged directory works and prunes older versions.
    mkdirSync(join(cache, "v0.4.0"), { recursive: true });
    mkdirSync(join(cache, "v0.6.0/bundle"), { recursive: true });
    writeFileSync(join(cache, "v0.6.0/index.html"), "<html>0.6</html>");
    writeFileSync(join(cache, "v0.6.0/bundle/tinkerglass.zip"), "zip");
    writeFileSync(join(cache, "pending.json"), JSON.stringify({
      version: "0.6.0", dir: "v0.6.0", sha256: "0".repeat(64), installedAt: new Date().toISOString(),
    }));
    const applied = applySiteUpdate(cache);
    assert.equal(applied?.activeVersion, "0.6.0");
    assert.equal(resolveActiveSite(bundled, cache).usingCache, true);
    assert.equal(resolveActiveSite(bundled, cache).activeVersion, "0.6.0");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("DesktopBridgeController handles USB link, DUML libusb0, host status and clean shutdown", async () => {
  const root = mkdtempSync(join(tmpdir(), "tg-desktop-ctrl-"));
  const closed: string[] = [];
  const ctrl = new DesktopBridgeController({
    appVersion: "0.5.0",
    bundledSiteDir: root,
    siteCacheDir: join(root, "site-cache"),
    cacheDir: join(root, "host-cache"),
    hostRuntime: new HostRuntime(join(root, "host-cache")),
    usb: {
      openLinkPipe: async () => ({
        send: async () => {},
        recv: async () => new Uint8Array([1, 2, 3]),
        close: async () => { closed.push("link"); },
      }),
      listDumlDevices: async () => [{
        vendorId: 0x2ca3,
        productId: 0x0020,
        serialNumber: "SER1",
        productName: "DJI Goggles 3",
        opened: false,
        configurations: [],
        open: async () => {},
        close: async () => { closed.push("duml"); },
        selectConfiguration: async () => {},
        claimInterface: async () => {},
        releaseInterface: async () => {},
        transferOut: async (_ep: number, data: BufferSource) => ({ bytesWritten: (data as Uint8Array).byteLength, status: "ok" }),
        transferIn: async () => ({ data: new DataView(new Uint8Array([9]).buffer), status: "ok" }),
        clearHalt: async () => {},
      } as unknown as USBDevice],
    },
  });
  const h = ctrl.handlers();
  try {
    const info = h["app:info"]() as { version: string };
    assert.equal(info.version, "0.5.0");
    await assert.rejects(async () => { await h["app:openExternal"]("file:///etc/passwd"); }, /only http/);

    const link = (await h["usb:linkOpen"]()) as { id: string };
    assert.ok(link.id);
    assert.deepEqual(await h["usb:linkRecv"](link.id), new Uint8Array([1, 2, 3]));

    const devs = (await h["usb:dumlList"]()) as { id: string; serialNumber: string }[];
    assert.equal(devs.length, 1);
    assert.equal(devs[0].serialNumber, "SER1");
    await h["usb:dumlOpen"](devs[0].id);
    assert.equal(await h["usb:dumlTransferOut"](devs[0].id, 4, new Uint8Array([1, 2])), 2);
    assert.deepEqual(await h["usb:dumlTransferIn"](devs[0].id, 5, 16), new Uint8Array([9]));

    const st = h["host:status"]({ modId: "pcdisplay", version: "0.6.0", host: { module: { file: "tinkerglass-host.mjs" } } }) as {
      available: boolean; hasModule: boolean; state: string;
    };
    assert.equal(st.available, true);
    assert.equal(st.hasModule, true);
    assert.equal(st.state, "missing");

    assert.deepEqual(h["updater:status"](), { state: "idle" });
    assert.deepEqual(await h["updater:check"](), { state: "idle" });
    await h["updater:install"]();

    await ctrl.closeAll();
    assert.ok(closed.includes("link"));
    assert.ok(closed.includes("duml"));
  } finally {
    await ctrl.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("build.mjs stages Electron desktop app reusing a synthetic npm package", () => {
  const root = mkdtempSync(join(tmpdir(), "tg-desktop-stage-"));
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  try {
    const npmDir = join(root, "npm");
    const outDir = join(root, "desktop");
    mkdirSync(join(npmDir, "dist"), { recursive: true });
    mkdirSync(join(npmDir, "site"), { recursive: true });
    writeFileSync(join(npmDir, "package.json"), JSON.stringify({
      name: "tinkerglass",
      version: "0.5.0",
      type: "module",
      bin: { tg: "dist/tg.js" },
      optionalDependencies: { koffi: "^3.5.0", usb: "^2.19.2" },
    }, null, 2) + "\n");
    writeFileSync(join(npmDir, "dist/tg.js"), "#!/usr/bin/env node\nconsole.log('tg');\n");
    writeFileSync(join(npmDir, "site/index.html"), "<!doctype html><h1>ok</h1>");

    const r = spawnSync(
      process.execPath,
      [join(repoRoot, "host/desktop/build.mjs"), `--npm=${npmDir}`, `--out=${outDir}`],
      { cwd: repoRoot, encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);

    const stagedPkg = JSON.parse(readFileSync(join(outDir, "app/package.json"), "utf8")) as {
      main: string;
      bin: { tg: string };
      dependencies?: Record<string, string>;
    };
    assert.equal(stagedPkg.main, "dist/desktop-main.cjs");
    assert.equal(stagedPkg.bin.tg, "dist/tg.js");
    assert.ok(stagedPkg.dependencies?.["electron-updater"], "electron-updater must be copied into staged package.json");
    for (const rel of [
      "app/dist/desktop-main.cjs",
      "app/dist/desktop-preload.cjs",
      "app/dist/tg.js",
      "app/site/index.html",
      "bin/tg",
      "bin/tg.cmd",
    ]) {
      assert.ok(existsSync(join(outDir, rel)), `missing ${rel}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
