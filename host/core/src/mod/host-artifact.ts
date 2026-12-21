// Pure-TS host artifact resolver, safe archive reader, and GitHub Release + Sigstore fetcher.
// Browser-compatible: no node:* imports so host/web and host/cli share the exact same logic.
import { sha256Hex } from "../bundle.ts";
import { parseAttestationBundle } from "./attestation.ts";
import type { HostBinAsset, HostBinUi, HostModuleDecl, HostPlatformKey, Manifest } from "./manifest.ts";
import { githubModSource, sameModSource, type ModSource } from "./source.ts";
import { assessTrust, NO_TRUST, TRUST_POLICY, type ModTrust, type TrustPolicy } from "./trust.ts";

export const HOST_BIN_MAX_BYTES = 256 * 1024 * 1024;
export const HOST_MODULE_MAX_BYTES = 4 * 1024 * 1024;

const PLATFORMS = new Set(["win32", "linux", "darwin"]);
const ARCHES = new Set(["x64", "arm64"]);

/** Normalize a Node/Electron (platform, arch) pair to a mod.json host platform key. */
export function hostPlatformKey(platform: string, arch: string): HostPlatformKey | null {
  if (!PLATFORMS.has(platform) || !ARCHES.has(arch)) return null;
  return `${platform}-${arch}` as HostPlatformKey;
}

export interface ResolvedHost {
  bin?: { name: string; asset: HostBinAsset; ui?: HostBinUi };
  module?: HostModuleDecl;
}

/** Resolve the host artifacts a manifest declares for the current OS/arch. */
export function resolveHostAsset(manifest: Pick<Manifest, "id" | "host">, platformKey: HostPlatformKey | null): ResolvedHost {
  const host = manifest.host;
  if (!host) return {};
  const out: ResolvedHost = {};
  if (host.bin && platformKey) {
    const asset = host.bin.assets[platformKey];
    if (asset) out.bin = { name: host.bin.name ?? manifest.id, asset, ...(host.bin.ui ? { ui: host.bin.ui } : {}) };
  }
  if (host.module) out.module = host.module;
  return out;
}

/** Substitute strictly `{port}` and `{serial}` in companion launch args (never through a shell). */
export function expandCompanionArgs(args: readonly string[], vars: { port: number; serial?: string }): string[] {
  if (!Number.isInteger(vars.port) || vars.port < 1 || vars.port > 65535)
    throw new RangeError(`invalid companion port: ${vars.port}`);
  return args.map((arg) => arg.replace(/\{([^{}]+)\}/g, (_, key: string) => {
    if (key === "port") return String(vars.port);
    if (key === "serial") return vars.serial ?? "";
    throw new Error(`unknown companion arg placeholder {${key}}`);
  }));
}

/** Validate and normalize an archive entry path against zip-slip / traversal attacks. */
export function safeArchivePath(entryPath: string): string {
  if (!entryPath || entryPath.includes("\0")) throw new Error(`unsafe archive entry path: ${JSON.stringify(entryPath)}`);
  if (entryPath.includes("\\")) throw new Error(`unsafe archive entry path (backslash): ${entryPath}`);
  if (/^[A-Za-z]:/.test(entryPath)) throw new Error(`unsafe archive entry path (drive prefix): ${entryPath}`);
  if (entryPath.startsWith("/")) throw new Error(`unsafe archive entry path (absolute): ${entryPath}`);
  const parts = entryPath.split("/").filter((part) => part.length > 0 && part !== ".");
  if (!parts.length) throw new Error(`empty archive entry path: ${JSON.stringify(entryPath)}`);
  if (parts.some((part) => part === "..")) throw new Error(`unsafe archive entry path (traversal): ${entryPath}`);
  return parts.join("/");
}

function readTarString(buf: Uint8Array, start: number, len: number): string {
  let end = start;
  const max = Math.min(start + len, buf.length);
  while (end < max && buf[end] !== 0) end++;
  return new TextDecoder("utf-8").decode(buf.subarray(start, end));
}

function readTarOctal(buf: Uint8Array, start: number, len: number): number {
  const s = readTarString(buf, start, len).trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) throw new Error(`invalid tar octal field: ${JSON.stringify(s)}`);
  return parseInt(s, 8);
}

/** Minimal POSIX USTAR/PAX tar reader (regular files only; rejects links and special nodes). */
export function parsePosixTar(bytes: Uint8Array, maxTotalBytes = HOST_BIN_MAX_BYTES): Map<string, { data: Uint8Array; mode: number }> {
  const files = new Map<string, { data: Uint8Array; mode: number }>();
  let offset = 0;
  let total = 0;
  let nextPath: string | null = null;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) if (header[i] !== 0) { allZero = false; break; }
    if (allZero) break;

    const rawName = readTarString(header, 0, 100);
    const mode = readTarOctal(header, 100, 8) & 0o7777;
    const size = readTarOctal(header, 124, 12);
    const typeFlag = header[156];
    const magic = readTarString(header, 257, 6);
    const prefix = magic.startsWith("ustar") ? readTarString(header, 345, 155) : "";
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) throw new Error("truncated tar entry");
    const padded = Math.ceil(size / 512) * 512;
    offset = dataStart + padded;

    // GNU LongLink name ('L') or PAX extended header ('x')
    if (typeFlag === 0x4c /* 'L' */) {
      nextPath = readTarString(bytes, dataStart, size).replace(/\n$/, "");
      continue;
    }
    if (typeFlag === 0x78 /* 'x' */) {
      const pax = new TextDecoder("utf-8").decode(bytes.subarray(dataStart, dataEnd));
      for (const line of pax.split("\n")) {
        const sp = line.indexOf(" ");
        if (sp < 0) continue;
        const kv = line.slice(sp + 1);
        if (kv.startsWith("path=")) nextPath = kv.slice(5);
      }
      continue;
    }
    // Global PAX header ('g')
    if (typeFlag === 0x67 /* 'g' */) continue;

    const entryName = nextPath ?? (prefix ? `${prefix}/${rawName}` : rawName);
    nextPath = null;

    // Directory ('5')
    if (typeFlag === 0x35 || entryName.endsWith("/")) continue;
    // Regular file ('0' or NUL)
    if (typeFlag !== 0 && typeFlag !== 0x30)
      throw new Error(`unsupported tar entry type ${String.fromCharCode(typeFlag)} for ${entryName}`);

    total += size;
    if (total > maxTotalBytes) throw new Error("tar archive exceeds size limit");
    const rel = safeArchivePath(entryName);
    if (files.has(rel)) throw new Error(`duplicate tar entry: ${rel}`);
    files.set(rel, { data: bytes.subarray(dataStart, dataEnd), mode });
  }
  return files;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

async function readStreamBounded(
  response: Response,
  maxBytes: number,
  onProgress?: (p: { loaded: number; total: number | null }) => void,
): Promise<Uint8Array> {
  const rawLen = response.headers.get("content-length");
  if (rawLen && (!/^\d+$/.test(rawLen) || Number(rawLen) > maxBytes))
    throw new Error("response exceeds size limit");
  const total = rawLen ? Number(rawLen) : null;
  if (!response.body) throw new Error("response has no body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      loaded += value.length;
      if (loaded > maxBytes) throw new Error("response exceeds size limit");
      chunks.push(value);
      onProgress?.({ loaded, total });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const out = new Uint8Array(loaded);
  let pos = 0;
  for (const chunk of chunks) { out.set(chunk, pos); pos += chunk.length; }
  return out;
}

function validateReleaseAssetHost(urlStr: string): void {
  if (!urlStr) return;
  const final = new URL(urlStr);
  if (final.protocol !== "https:" || !["github.com", "release-assets.githubusercontent.com"].includes(final.hostname))
    throw new Error("unexpected GitHub release download host");
}

export interface HostAssetFetchResult {
  bytes: Uint8Array;
  sha256: string;
  assetId: number;
  trust: ModTrust;
  reasons: string[];
}

/**
 * Download a mod's host artifact (binary archive or single-file `.mjs`) from the exact same
 * GitHub Release tag as the goggles mod and evaluate its Sigstore attestations.
 */
export async function fetchGitHubHostAsset(opts: {
  source: ModSource;
  tag: string;
  assetName: string;
  maxBytes: number;
  fetcher?: typeof fetch;
  onProgress?: (p: { loaded: number; total: number | null }) => void;
  policy?: TrustPolicy;
}): Promise<HostAssetFetchResult> {
  const { source, tag, assetName, maxBytes, onProgress } = opts;
  const fetcher = opts.fetcher ?? fetch;
  const policy = opts.policy ?? TRUST_POLICY;
  if (!sameModSource(githubModSource(source.url), source))
    throw new Error("invalid mod source");
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(assetName) || assetName === "." || assetName === "..")
    throw new Error(`invalid host asset name: ${assetName}`);
  const encodedTag = encodeURIComponent(tag);
  const relRes = await fetcher(`https://api.github.com/repos/${source.owner}/${source.repo}/releases/tags/${encodedTag}`, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!relRes.ok) throw new Error(`GitHub release lookup failed: HTTP ${relRes.status}`);
  const rel: unknown = JSON.parse(new TextDecoder().decode(await readStreamBounded(relRes, 2 * 1024 * 1024)));
  if (!isRecord(rel) || rel.draft !== false || rel.prerelease !== false ||
      rel.tag_name !== tag || !Array.isArray(rel.assets))
    throw new Error(`invalid GitHub stable release for ${source.url}@${tag}`);
  const matches = rel.assets.filter(isRecord).filter((a) => a.name === assetName);
  if (matches.length !== 1)
    throw new Error(`release ${tag} must have one ${assetName} asset (found ${matches.length})`);
  const asset = matches[0];
  if (typeof asset.id !== "number" || !Number.isSafeInteger(asset.id) || asset.id <= 0 ||
      asset.state !== "uploaded" || typeof asset.size !== "number" || !Number.isSafeInteger(asset.size) ||
      asset.size < 0 || asset.size > maxBytes ||
      !(asset.digest === null || asset.digest === undefined || (typeof asset.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(asset.digest))))
    throw new Error(`invalid GitHub release asset metadata for ${assetName}`);

  const dlUrl = `https://github.com/${source.owner}/${source.repo}/releases/download/${encodedTag}/${encodeURIComponent(assetName)}`;
  const dlRes = await fetcher(dlUrl, { redirect: "follow" });
  if (!dlRes.ok) throw new Error(`GitHub host asset download failed: HTTP ${dlRes.status}`);
  validateReleaseAssetHost(dlRes.url);
  const bytes = await readStreamBounded(dlRes, maxBytes, onProgress);
  if (bytes.length !== asset.size) throw new Error(`host asset size mismatch for ${assetName}`);
  const sha256 = await sha256Hex(bytes);
  if (typeof asset.digest === "string" && asset.digest !== `sha256:${sha256}`)
    throw new Error(`host asset digest mismatch for ${assetName}`);

  const { trust, reasons } = await fetchHostAssetTrust(source, tag, sha256, fetcher, policy);
  return { bytes, sha256, assetId: asset.id, trust, reasons };
}

/** Query GitHub's attestations API for a release asset digest and verify with Sigstore. */
export async function fetchHostAssetTrust(
  source: ModSource,
  tag: string,
  sha256: string,
  fetcher: typeof fetch = fetch,
  policy: TrustPolicy = TRUST_POLICY,
): Promise<{ trust: ModTrust; reasons: string[] }> {
  try {
    const res = await fetcher(`https://api.github.com/repos/${source.owner}/${source.repo}/attestations/sha256:${sha256}`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (res.status === 404) return { trust: { ...NO_TRUST }, reasons: ["no attestation published"] };
    if (!res.ok) return { trust: { ...NO_TRUST }, reasons: [`attestation lookup failed: HTTP ${res.status}`] };
    const body: unknown = JSON.parse(new TextDecoder().decode(await readStreamBounded(res, 4 * 1024 * 1024)));
    const items = isRecord(body) && Array.isArray(body.attestations) ? body.attestations : [];
    const bundles: { bundle: unknown }[] = [];
    for (const item of items) {
      if (!isRecord(item) || !("bundle" in item)) continue;
      try { bundles.push({ bundle: parseAttestationBundle(item.bundle, sha256) }); }
      catch { /* ignore malformed or wrong-subject bundle */ }
    }
    if (!bundles.length) return { trust: { ...NO_TRUST }, reasons: ["no matching attestation bundle"] };
    return await assessTrust(bundles, source, tag, sha256, policy);
  } catch (e) {
    return { trust: { ...NO_TRUST }, reasons: [e instanceof Error ? e.message : String(e)] };
  }
}
