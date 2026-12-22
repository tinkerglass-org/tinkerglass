// Shared Node host runtime for mod companions (`host.bin`) and single-file ESM host modules
// (`host.module`). Used identically by both `tg` CLI and the Electron desktop app so both share
// one cache, one verification pipeline, and one execution path.
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync, unzipSync } from "fflate";
import { sha256Hex } from "../../core/src/bundle.ts";
import type { Pipe } from "../../core/src/link.ts";
import {
  expandCompanionArgs,
  fetchGitHubHostAsset,
  HOST_BIN_MAX_BYTES,
  HOST_MODULE_MAX_BYTES,
  hostPlatformKey,
  parsePosixTar,
  safeArchivePath,
} from "../../core/src/mod/host-artifact.ts";
import type { HostBinDecl, HostBinUi, HostModuleDecl, HostPlatformKey } from "../../core/src/mod/manifest.ts";
import type { ModSource } from "../../core/src/mod/source.ts";
import { isTrusted, untrustedError, type ModTrust, type TrustPolicy } from "../../core/src/mod/trust.ts";
import { openWindowsLinkPipe } from "./winusb-pipe.ts";

export interface CachedHostMeta {
  modId: string;
  version: string;
  kind: "bin" | "module";
  platformKey: string;
  source: string;
  tag: string;
  asset: string;
  sha256: string;
  trust: ModTrust;
  exe?: string;
  entry?: string;
  ui?: { args: string[]; health: string; embed_path?: string };
  installedAt: string;
}

export interface HostModuleContext {
  modId: string;
  version: string;
  cacheDir: string;
  serial?: string;
  log: (line: string) => void;
  getUsbDevices?: () => Promise<USBDevice[]>;
  openWindowsLinkPipe?: () => Promise<Pipe | null>;
}

async function defaultUsbDevices(): Promise<USBDevice[]> {
  let mod: { WebUSB: new (o: { allowAllDevices: boolean }) => USB };
  try { mod = await import("usb") as typeof import("usb"); }
  catch { throw new Error("the 'usb' package is missing (pnpm install; on Linux it needs libusb)"); }
  return await new mod.WebUSB({ allowAllDevices: true }).getDevices();
}

function withHostHelpers(ctx: HostModuleContext): HostModuleContext {
  return {
    ...ctx,
    getUsbDevices: ctx.getUsbDevices ?? defaultUsbDevices,
    openWindowsLinkPipe: ctx.openWindowsLinkPipe ?? (process.platform === "win32" ? openWindowsLinkPipe : async () => null),
  };
}

export interface HostModuleExports {
  cli?: (args: string[], ctx: HostModuleContext) => Promise<number | void> | number | void;
  rpc?: Record<string, (params: unknown, ctx: HostModuleContext) => Promise<unknown> | unknown>;
}

export function hostCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TG_HOST_CACHE) return resolve(env.TG_HOST_CACHE);
  if (process.platform === "win32") {
    const base = env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    return join(base, "tinkerglass", "host");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Caches", "tinkerglass", "host");
  }
  const xdg = env.XDG_CACHE_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".cache");
  return join(base, "tinkerglass", "host");
}

function assertModId(modId: string): void {
  if (!/^[a-z][a-z0-9_]{1,31}$/.test(modId)) throw new Error(`invalid mod ID: ${modId}`);
}

function assertVersion(version: string): void {
  if (!/^[A-Za-z0-9._+-]{1,63}$/.test(version) || version.includes(".."))
    throw new Error(`invalid mod version: ${version}`);
}

function ensureInside(rootDir: string, target: string): string {
  const rel = relative(resolve(rootDir), resolve(target));
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes(".."))
    throw new Error(`path escapes target directory: ${target}`);
  return resolve(target);
}

function artifactDir(cacheDir: string, modId: string, version: string, kind: "bin" | "module", platformKey: string): string {
  assertModId(modId);
  assertVersion(version);
  const slot = kind === "module" ? "module" : `bin-${platformKey}`;
  return join(cacheDir, modId, version, slot);
}

function readMeta(dir: string): CachedHostMeta | null {
  const metaPath = join(dir, "meta.json");
  if (!existsSync(metaPath)) return null;
  try { return JSON.parse(readFileSync(metaPath, "utf8")) as CachedHostMeta; }
  catch { return null; }
}

/** List all cached mod host binaries and ESM host modules. */
export function listCachedHostArtifacts(cacheDir = hostCacheDir()): (CachedHostMeta & { dir: string })[] {
  if (!existsSync(cacheDir)) return [];
  const results: (CachedHostMeta & { dir: string })[] = [];
  for (const modEntry of readdirSync(cacheDir, { withFileTypes: true })) {
    if (!modEntry.isDirectory() || modEntry.name.startsWith(".")) continue;
    const modDir = join(cacheDir, modEntry.name);
    for (const verEntry of readdirSync(modDir, { withFileTypes: true })) {
      if (!verEntry.isDirectory() || verEntry.name.startsWith(".")) continue;
      const verDir = join(modDir, verEntry.name);
      for (const slotEntry of readdirSync(verDir, { withFileTypes: true })) {
        if (!slotEntry.isDirectory() || slotEntry.name.startsWith(".")) continue;
        const slotDir = join(verDir, slotEntry.name);
        const meta = readMeta(slotDir);
        if (meta) results.push({ ...meta, dir: slotDir });
      }
    }
  }
  return results.sort((a, b) => a.modId.localeCompare(b.modId) || a.version.localeCompare(b.version) || a.kind.localeCompare(b.kind));
}

/** Stage a locally built `.mjs` host module or binary executable into the host cache for dev/testing. */
export async function linkLocalHostArtifact(opts: {
  modId: string;
  version: string;
  kind: "bin" | "module";
  path: string;
  ui?: HostBinUi;
  cacheDir?: string;
}): Promise<{ dir: string; targetPath: string; meta: CachedHostMeta }> {
  const srcPath = resolve(opts.path);
  if (!existsSync(srcPath)) throw new Error(`host artifact not found: ${srcPath}`);
  const cacheDir = opts.cacheDir ?? hostCacheDir();
  const key = opts.kind === "module" ? "any" : (hostPlatformKey(process.platform, process.arch) ?? `${process.platform}-${process.arch}`);
  const dir = artifactDir(cacheDir, opts.modId, opts.version, opts.kind, key);
  const fileName = basename(srcPath);
  const sha256 = await sha256Hex(readFileSync(srcPath));
  mkdirSync(dir, { recursive: true });
  const targetPath = ensureInside(dir, join(dir, fileName));
  copyFileSync(srcPath, targetPath);
  if (opts.kind === "bin" && process.platform !== "win32") chmodSync(targetPath, 0o755);
  const meta: CachedHostMeta = {
    modId: opts.modId,
    version: opts.version,
    kind: opts.kind,
    platformKey: key,
    source: "local",
    tag: `v${opts.version}`,
    asset: fileName,
    sha256,
    trust: { provenance: false, org: false, maintainer: false },
    ...(opts.kind === "module" ? { entry: fileName } : { exe: fileName }),
    ...(opts.kind === "bin" && opts.ui ? { ui: opts.ui } : {}),
    installedAt: new Date().toISOString(),
  };
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  cleanHostCache({ modId: opts.modId, keepVersion: opts.version, cacheDir });
  return { dir, targetPath, meta };
}

/** Remove cached host artifacts for one mod (optionally keeping one version) or all mods. */
export function cleanHostCache(opts: { modId?: string; keepVersion?: string; cacheDir?: string } = {}): number {
  const cacheDir = opts.cacheDir ?? hostCacheDir();
  if (!existsSync(cacheDir)) return 0;
  let removed = 0;
  if (!opts.modId) {
    rmSync(cacheDir, { recursive: true, force: true });
    return 1;
  }
  assertModId(opts.modId);
  const modDir = join(cacheDir, opts.modId);
  if (!existsSync(modDir)) return 0;
  if (!opts.keepVersion) {
    rmSync(modDir, { recursive: true, force: true });
    return 1;
  }
  for (const verEntry of readdirSync(modDir, { withFileTypes: true })) {
    if (verEntry.name === opts.keepVersion) continue;
    rmSync(join(modDir, verEntry.name), { recursive: true, force: true });
    removed++;
  }
  return removed;
}

function extractArchiveTo(fileName: string, bytes: Uint8Array, destDir: string, maxTotalBytes: number): void {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".zip")) {
    let total = 0;
    const entries = unzipSync(bytes, {
      filter(file) {
        total += file.originalSize;
        if (total > maxTotalBytes) throw new Error("zip archive exceeds unpacked size limit");
        return !file.name.endsWith("/");
      },
    });
    for (const [rawPath, data] of Object.entries(entries)) {
      const rel = safeArchivePath(rawPath);
      const outPath = ensureInside(destDir, join(destDir, rel));
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, data);
    }
    return;
  }
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    const tar = gunzipSync(bytes);
    const entries = parsePosixTar(tar, maxTotalBytes);
    for (const [rel, entry] of entries) {
      const outPath = ensureInside(destDir, join(destDir, rel));
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, entry.data);
      if (process.platform !== "win32" && (entry.mode & 0o111) !== 0)
        chmodSync(outPath, 0o755);
    }
    return;
  }
  // Raw single binary asset
  const rel = safeArchivePath(fileName);
  const outPath = ensureInside(destDir, join(destDir, rel));
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, bytes);
}

export interface EnsureHostBaseOpts {
  modId: string;
  version: string;
  source: ModSource;
  tag: string;
  cacheDir?: string;
  allowUntrusted?: boolean;
  approvedUntrusted?: boolean;
  onProgress?: (p: { loaded: number; total: number | null }) => void;
  fetcher?: typeof fetch;
  policy?: TrustPolicy;
}

export interface EnsureHostBinOpts extends EnsureHostBaseOpts {
  bin: HostBinDecl;
  platformKey?: HostPlatformKey;
}

export async function ensureHostBin(opts: EnsureHostBinOpts): Promise<{ dir: string; exePath: string; meta: CachedHostMeta }> {
  const cacheDir = opts.cacheDir ?? hostCacheDir();
  const key = opts.platformKey ?? hostPlatformKey(process.platform, process.arch);
  if (!key) throw new Error(`unsupported host platform: ${process.platform}-${process.arch}`);
  const asset = opts.bin.assets[key];
  if (!asset) throw new Error(`${opts.modId} has no host binary for ${key}`);

  const dir = artifactDir(cacheDir, opts.modId, opts.version, "bin", key);
  const cached = readMeta(dir);
  if (cached?.exe && cached.sha256) {
    const exePath = ensureInside(dir, join(dir, cached.exe));
    if (existsSync(exePath)) return { dir, exePath, meta: cached };
  }

  const fetched = await fetchGitHubHostAsset({
    source: opts.source,
    tag: opts.tag,
    assetName: asset.file,
    maxBytes: HOST_BIN_MAX_BYTES,
    fetcher: opts.fetcher,
    onProgress: opts.onProgress,
    policy: opts.policy,
  });
  if (!isTrusted(fetched.trust) && !opts.allowUntrusted && !opts.approvedUntrusted)
    throw untrustedError(opts.source, opts.tag, fetched.reasons);

  const parent = dirname(dir);
  mkdirSync(parent, { recursive: true });
  const stage = join(parent, `.stage-${opts.modId}-${process.pid}-${Date.now()}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  try {
    extractArchiveTo(asset.file, fetched.bytes, stage, HOST_BIN_MAX_BYTES);
    const exeRel = safeArchivePath(asset.exe);
    const stagedExe = ensureInside(stage, join(stage, exeRel));
    if (!existsSync(stagedExe)) throw new Error(`extracted archive ${asset.file} is missing executable ${exeRel}`);
    if (process.platform !== "win32") chmodSync(stagedExe, 0o755);
    const meta: CachedHostMeta = {
      modId: opts.modId,
      version: opts.version,
      kind: "bin",
      platformKey: key,
      source: opts.source.url,
      tag: opts.tag,
      asset: asset.file,
      sha256: fetched.sha256,
      trust: fetched.trust,
      exe: exeRel,
      ...(opts.bin.ui ? { ui: opts.bin.ui } : {}),
      installedAt: new Date().toISOString(),
    };
    writeFileSync(join(stage, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
    rmSync(dir, { recursive: true, force: true });
    renameSync(stage, dir);
    cleanHostCache({ modId: opts.modId, keepVersion: opts.version, cacheDir });
    return { dir, exePath: ensureInside(dir, join(dir, exeRel)), meta };
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    throw e;
  }
}

export interface EnsureHostModuleOpts extends EnsureHostBaseOpts {
  module: HostModuleDecl;
}

export async function ensureHostModule(opts: EnsureHostModuleOpts): Promise<{ dir: string; entryPath: string; meta: CachedHostMeta }> {
  const cacheDir = opts.cacheDir ?? hostCacheDir();
  const dir = artifactDir(cacheDir, opts.modId, opts.version, "module", "any");
  const cached = readMeta(dir);
  if (cached?.entry && cached.sha256) {
    const entryPath = ensureInside(dir, join(dir, cached.entry));
    if (existsSync(entryPath)) return { dir, entryPath, meta: cached };
  }

  const fetched = await fetchGitHubHostAsset({
    source: opts.source,
    tag: opts.tag,
    assetName: opts.module.file,
    maxBytes: HOST_MODULE_MAX_BYTES,
    fetcher: opts.fetcher,
    onProgress: opts.onProgress,
    policy: opts.policy,
  });
  if (!isTrusted(fetched.trust) && !opts.allowUntrusted && !opts.approvedUntrusted)
    throw untrustedError(opts.source, opts.tag, fetched.reasons);

  const entryRel = safeArchivePath(opts.module.file);
  const parent = dirname(dir);
  mkdirSync(parent, { recursive: true });
  const stage = join(parent, `.stage-mod-${opts.modId}-${process.pid}-${Date.now()}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  try {
    writeFileSync(ensureInside(stage, join(stage, entryRel)), fetched.bytes);
    const meta: CachedHostMeta = {
      modId: opts.modId,
      version: opts.version,
      kind: "module",
      platformKey: "any",
      source: opts.source.url,
      tag: opts.tag,
      asset: opts.module.file,
      sha256: fetched.sha256,
      trust: fetched.trust,
      entry: entryRel,
      installedAt: new Date().toISOString(),
    };
    writeFileSync(join(stage, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
    rmSync(dir, { recursive: true, force: true });
    renameSync(stage, dir);
    cleanHostCache({ modId: opts.modId, keepVersion: opts.version, cacheDir });
    return { dir, entryPath: ensureInside(dir, join(dir, entryRel)), meta };
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    throw e;
  }
}

async function allocateLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") { srv.close(); reject(new Error("could not allocate loopback port")); return; }
      const { port } = addr;
      srv.close((err) => err ? reject(err) : resolve(port));
    });
  });
}

async function waitForHealth(url: string, proc: ChildProcess, timeoutMs: number): Promise<void> {
  let exited: string | null = null;
  const onExit = (code: number | null, sig: NodeJS.Signals | null) => { exited = sig ?? `exit ${code}`; };
  proc.once("exit", onExit);
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      if (exited !== null) throw new Error(`companion exited before becoming ready (${exited})`);
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
        if (res.ok) return;
      } catch { /* retry until ready */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`companion did not answer ${url} within ${timeoutMs / 1000} s`);
  } finally {
    proc.off("exit", onExit);
  }
}

interface RunningCompanion {
  modId: string;
  version: string;
  proc: ChildProcess;
  port: number;
  url: string;
  embedUrl: string;
  pid: number;
  trust: ModTrust;
}

export interface CompanionStatusInfo {
  state: "missing" | "downloading" | "cached" | "starting" | "running";
  version?: string;
  port?: number;
  url?: string;
  embedUrl?: string;
  pid?: number;
  progress?: { loaded: number; total: number | null };
  trust?: ModTrust;
}

/** Manages companion processes and loaded ESM host modules shared between UI and CLI. */
export class HostRuntime {
  private readonly cacheDir: string;
  private readonly running = new Map<string, RunningCompanion>();
  private readonly starting = new Set<string>();
  private readonly downloads = new Map<string, { loaded: number; total: number | null }>();
  private readonly modules = new Map<string, { entryPath: string; mod: HostModuleExports }>();

  constructor(cacheDir = hostCacheDir()) {
    this.cacheDir = cacheDir;
  }

  activePorts(): number[] {
    return [...this.running.values()].map((c) => c.port);
  }

  companionStatus(modId: string, expectedVersion?: string): CompanionStatusInfo {
    const live = this.running.get(modId);
    if (live && live.proc.exitCode === null && live.proc.signalCode === null) {
      return {
        state: "running",
        version: live.version,
        port: live.port,
        url: live.url,
        embedUrl: live.embedUrl,
        pid: live.pid,
        trust: live.trust,
      };
    }
    if (this.starting.has(modId)) return { state: "starting", version: expectedVersion };
    const dl = this.downloads.get(modId);
    if (dl) return { state: "downloading", version: expectedVersion, progress: dl };
    const cached = listCachedHostArtifacts(this.cacheDir)
      .find((a) => a.modId === modId && a.kind === "bin" && (!expectedVersion || a.version === expectedVersion));
    if (cached) return { state: "cached", version: cached.version, trust: cached.trust };
    return { state: "missing", version: expectedVersion };
  }

  async startCompanion(
    opts: EnsureHostBinOpts & { serial?: string; healthTimeoutMs?: number },
  ): Promise<{ port: number; url: string; embedUrl: string; pid: number }> {
    const existing = this.running.get(opts.modId);
    if (existing && existing.proc.exitCode === null && existing.proc.signalCode === null && existing.version === opts.version) {
      return { port: existing.port, url: existing.url, embedUrl: existing.embedUrl, pid: existing.pid };
    }
    if (existing) await this.stopCompanion(opts.modId);
    const ui = opts.bin.ui;
    if (!ui) throw new Error(`${opts.modId}'s host binary does not declare a UI server`);

    this.downloads.set(opts.modId, { loaded: 0, total: null });
    let ensured: Awaited<ReturnType<typeof ensureHostBin>>;
    try {
      ensured = await ensureHostBin({
        ...opts,
        cacheDir: this.cacheDir,
        onProgress: (p) => {
          this.downloads.set(opts.modId, p);
          opts.onProgress?.(p);
        },
      });
    } finally {
      this.downloads.delete(opts.modId);
    }

    this.starting.add(opts.modId);
    try {
      const port = await allocateLoopbackPort();
      const args = expandCompanionArgs(ui.args, { port, serial: opts.serial });
      const proc = spawn(ensured.exePath, args, {
        cwd: ensured.dir,
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      });
      const url = `http://127.0.0.1:${port}`;
      const embedUrl = `${url}${ui.embed_path ?? "/"}`;
      proc.once("exit", () => {
        if (this.running.get(opts.modId)?.proc === proc) this.running.delete(opts.modId);
      });
      try {
        await waitForHealth(`${url}${ui.health}`, proc, opts.healthTimeoutMs ?? 15_000);
      } catch (e) {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        throw e;
      }
      const entry: RunningCompanion = {
        modId: opts.modId,
        version: opts.version,
        proc,
        port,
        url,
        embedUrl,
        pid: proc.pid ?? 0,
        trust: ensured.meta.trust,
      };
      this.running.set(opts.modId, entry);
      return { port, url, embedUrl, pid: entry.pid };
    } finally {
      this.starting.delete(opts.modId);
    }
  }

  async stopCompanion(modId: string): Promise<void> {
    const entry = this.running.get(modId);
    if (!entry) return;
    this.running.delete(modId);
    if (entry.proc.exitCode !== null || entry.proc.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (entry.proc.exitCode === null && entry.proc.signalCode === null) entry.proc.kill("SIGKILL");
        resolve();
      }, 2000);
      timer.unref();
      entry.proc.once("exit", () => { clearTimeout(timer); resolve(); });
      entry.proc.kill("SIGTERM");
    });
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.running.keys()].map((id) => this.stopCompanion(id)));
  }

  async loadModule(entryPath: string): Promise<HostModuleExports> {
    const cached = this.modules.get(entryPath);
    if (cached) return cached.mod;
    const mod = (await import(pathToFileURL(entryPath).href)) as HostModuleExports;
    this.modules.set(entryPath, { entryPath, mod });
    return mod;
  }

  async callModuleRpc(opts: EnsureHostModuleOpts, method: string, params: unknown, ctx: HostModuleContext): Promise<unknown> {
    const { entryPath } = await ensureHostModule({ ...opts, cacheDir: this.cacheDir });
    const mod = await this.loadModule(entryPath);
    const fn = mod.rpc && Object.hasOwn(mod.rpc, method) ? mod.rpc[method] : undefined;
    if (typeof fn !== "function") throw new Error(`host module ${opts.modId} has no RPC method "${method}"`);
    return await fn(params, withHostHelpers(ctx));
  }

  async runCliModule(entryPath: string, argv: string[], ctx: HostModuleContext): Promise<number> {
    const mod = await this.loadModule(entryPath);
    if (typeof mod.cli !== "function") throw new Error(`host module ${ctx.modId} exports no cli() handler`);
    const rc = await mod.cli(argv, withHostHelpers(ctx));
    return typeof rc === "number" ? rc : 0;
  }

  async runCliBin(exePath: string, argv: string[], cwd?: string): Promise<number> {
    return await new Promise<number>((resolve, reject) => {
      const proc = spawn(exePath, argv, { cwd, stdio: "inherit", shell: false });
      proc.on("error", reject);
      proc.on("close", (code) => resolve(code ?? 1));
    });
  }
}

export const defaultHostRuntime = new HostRuntime();

/** Look up the newest cached host artifact (preferring module over bin if both exist) for a mod ID. */
export function findCachedModArtifact(modId: string, cacheDir = hostCacheDir()): (CachedHostMeta & { dir: string }) | null {
  const matches = listCachedHostArtifacts(cacheDir).filter((a) => a.modId === modId);
  if (!matches.length) return null;
  const mod = matches.filter((a) => a.kind === "module").at(-1);
  if (mod) return mod;
  return matches.filter((a) => a.kind === "bin").at(-1) ?? null;
}

/** Run a cached mod's CLI entry (`host.module` or `host.bin`). Returns null if not cached. */
export async function runCachedModCli(modId: string, argv: string[], cacheDir = hostCacheDir()): Promise<number | null> {
  const found = findCachedModArtifact(modId, cacheDir);
  if (!found) return null;
  const ctx: HostModuleContext = {
    modId,
    version: found.version,
    cacheDir,
    log: (line) => process.stderr.write(`${line}\n`),
  };
  if (found.kind === "module" && found.entry) {
    return await defaultHostRuntime.runCliModule(ensureInside(found.dir, join(found.dir, found.entry)), argv, ctx);
  }
  if (found.kind === "bin" && found.exe) {
    return await defaultHostRuntime.runCliBin(ensureInside(found.dir, join(found.dir, found.exe)), argv, found.dir);
  }
  return null;
}
