// Offline-first + self-updating static web UI cache for the Electron desktop app.
// The installer ships a bundled copy of `site/` (from `out/npm/site`); newer signed static site
// releases (`tinkerglass-site.zip`) are verified with Sigstore org trust and extracted here so
// the Electron shell itself rarely needs updating.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { unzipSync } from "fflate";
import { gt, valid } from "semver";
import { fetchGitHubHostAsset, safeArchivePath } from "../../core/src/mod/host-artifact.ts";
import { githubModSource } from "../../core/src/mod/source.ts";
import type { TrustPolicy } from "../../core/src/mod/trust.ts";

export const SITE_ARCHIVE_NAME = "tinkerglass-site.zip";
export const SITE_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_REPO = "https://github.com/tinkerglass-org/tinkerglass";

interface Pointer {
  version: string;
  dir: string;
  sha256: string;
  installedAt: string;
}

export interface ActiveSiteInfo {
  activeDir: string;
  activeVersion: string | null;
  pendingVersion: string | null;
  usingCache: boolean;
}

function readPointer(path: string): Pointer | null {
  if (!existsSync(path)) return null;
  try {
    const p = JSON.parse(readFileSync(path, "utf8")) as Pointer;
    if (typeof p.version !== "string" || typeof p.dir !== "string" || typeof p.sha256 !== "string") return null;
    return p;
  } catch {
    return null;
  }
}

function isValidSiteDir(dir: string): boolean {
  return existsSync(join(dir, "index.html")) && existsSync(join(dir, "bundle", "tinkerglass.zip"));
}

function ensureInside(rootDir: string, target: string): string {
  const rel = relative(resolve(rootDir), resolve(target));
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes(".."))
    throw new Error(`path escapes site cache: ${target}`);
  return resolve(target);
}

/** Resolve which static site directory the desktop window should serve. */
export function resolveActiveSite(bundledDir: string, cacheDir: string): ActiveSiteInfo {
  const active = readPointer(join(cacheDir, "active.json"));
  const pending = readPointer(join(cacheDir, "pending.json"));
  if (active) {
    const candidate = join(cacheDir, active.dir);
    if (!active.dir.includes("..") && !isAbsolute(active.dir) && isValidSiteDir(candidate)) {
      return {
        activeDir: candidate,
        activeVersion: active.version,
        pendingVersion: pending?.version ?? null,
        usingCache: true,
      };
    }
  }
  return {
    activeDir: bundledDir,
    activeVersion: null,
    pendingVersion: pending?.version ?? null,
    usingCache: false,
  };
}

/** Check GitHub Releases for a newer Sigstore-verified static site zip and stage it as pending. */
export async function checkSiteUpdate(opts: {
  currentVersion: string;
  cacheDir: string;
  repoUrl?: string;
  fetcher?: typeof fetch;
  policy?: TrustPolicy;
}): Promise<{ available: boolean; version?: string; error?: string }> {
  const fetcher = opts.fetcher ?? fetch;
  const source = githubModSource(opts.repoUrl ?? DEFAULT_REPO);
  try {
    const res = await fetcher(`https://api.github.com/repos/${source.owner}/${source.repo}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) return { available: false, error: `release lookup failed: HTTP ${res.status}` };
    const latest = (await res.json()) as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown };
    if (latest.draft !== false || latest.prerelease !== false || typeof latest.tag_name !== "string")
      return { available: false };
    const tag = latest.tag_name;
    const version = tag.startsWith("v") ? tag.slice(1) : tag;
    if (!valid(version) || (valid(opts.currentVersion) && !gt(version, opts.currentVersion)))
      return { available: false };
    const assets = Array.isArray(latest.assets) ? latest.assets : [];
    if (!assets.some((a) => a && typeof a === "object" && (a as { name?: unknown }).name === SITE_ARCHIVE_NAME))
      return { available: false };

    const pending = readPointer(join(opts.cacheDir, "pending.json"));
    if (pending?.version === version && isValidSiteDir(join(opts.cacheDir, pending.dir))) {
      return { available: true, version };
    }

    const fetched = await fetchGitHubHostAsset({
      source,
      tag,
      assetName: SITE_ARCHIVE_NAME,
      maxBytes: SITE_MAX_BYTES,
      fetcher,
      policy: opts.policy,
    });
    // Only official org-built static sites may auto-update the desktop UI.
    if (!fetched.trust.org) {
      return { available: false, error: `site release ${tag} is not attested by ${source.owner}` };
    }

    const slotName = `v${version}`;
    const destDir = ensureInside(opts.cacheDir, join(opts.cacheDir, slotName));
    const stageDir = ensureInside(opts.cacheDir, join(opts.cacheDir, `.stage-${version}-${process.pid}`));
    mkdirSync(opts.cacheDir, { recursive: true });
    rmSync(stageDir, { recursive: true, force: true });
    mkdirSync(stageDir, { recursive: true });
    try {
      let total = 0;
      const entries = unzipSync(fetched.bytes, {
        filter(file) {
          total += file.originalSize;
          if (total > SITE_MAX_BYTES) throw new Error("site archive exceeds unpacked limit");
          return !file.name.endsWith("/");
        },
      });
      for (const [rawPath, data] of Object.entries(entries)) {
        const rel = safeArchivePath(rawPath);
        const outPath = ensureInside(stageDir, join(stageDir, rel));
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, data);
      }
      if (!isValidSiteDir(stageDir)) throw new Error("site archive missing index.html or bundle/tinkerglass.zip");
      rmSync(destDir, { recursive: true, force: true });
      renameSync(stageDir, destDir);
      const pointer: Pointer = {
        version,
        dir: slotName,
        sha256: fetched.sha256,
        installedAt: new Date().toISOString(),
      };
      writeFileSync(join(opts.cacheDir, "pending.json"), JSON.stringify(pointer, null, 2) + "\n");
      return { available: true, version };
    } catch (e) {
      rmSync(stageDir, { recursive: true, force: true });
      throw e;
    }
  } catch (e) {
    return { available: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Promote a staged pending site release to active and prune older cached versions. */
export function applySiteUpdate(cacheDir: string): ActiveSiteInfo | null {
  const pendingPath = join(cacheDir, "pending.json");
  const pending = readPointer(pendingPath);
  if (!pending) return null;
  const candidate = ensureInside(cacheDir, join(cacheDir, pending.dir));
  if (!isValidSiteDir(candidate)) return null;
  writeFileSync(join(cacheDir, "active.json"), JSON.stringify(pending, null, 2) + "\n");
  rmSync(pendingPath, { force: true });
  for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === pending.dir) continue;
    rmSync(join(cacheDir, entry.name), { recursive: true, force: true });
  }
  return {
    activeDir: candidate,
    activeVersion: pending.version,
    pendingVersion: null,
    usingCache: true,
  };
}
