// What an installed copy (no checkout to build from) uses instead: its own version's GitHub release.
// release.yml attaches tinkerglass-<version>.zip to the tag v<version>: the device bundle plus the built
// site (host/release/pack-release.mjs).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize, sep } from "node:path";
import { unzipSync } from "fflate";
import { readBundle, type Bundle } from "../../core/src/bundle.ts";

export const UPSTREAM = "tinkerglass-org/tinkerglass";

/** Downloads the release's zip (a public asset: no `gh`, no login) into a fresh temp dir. */
async function download(version: string, repo: string, get: typeof fetch): Promise<{ dir: string; zip: string }> {
  const name = `tinkerglass-${version}.zip`;
  const url = `https://github.com/${repo}/releases/download/v${version}/${name}`;
  const r = await get(url, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`no release v${version} with ${name} in ${repo} (HTTP ${r.status}: ${url})`);
  const dir = mkdtempSync(join(tmpdir(), "tg-release-"));
  const zip = join(dir, name);
  writeFileSync(zip, new Uint8Array(await r.arrayBuffer()));
  return { dir, zip };
}

/** The release's bundle, which must be of exactly this version. */
export async function releaseBundle(version: string, repo: string, get: typeof fetch = fetch): Promise<Bundle> {
  const { dir, zip } = await download(version, repo, get);
  try {
    const bundle = await readBundle(new Uint8Array(readFileSync(zip)), repo === UPSTREAM ? "official" : "local");
    if (bundle.meta.version !== version) throw new Error(`release v${version} holds a bundle of ${bundle.meta.version}`);
    return bundle;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The release's site, unpacked; `dir` is a temp dir for the caller to remove. */
export async function releaseSite(version: string, repo: string, get: typeof fetch = fetch): Promise<{ dir: string; site: string }> {
  const { dir, zip } = await download(version, repo, get);
  const site = join(dir, "site");
  try {
    const raw = unzipSync(new Uint8Array(readFileSync(zip)));
    const built = (await readBundle(new Uint8Array(readFileSync(zip)), "official")).meta.version;
    if (built !== version) throw new Error(`release v${version} holds a bundle of ${built}`);
    for (const [path, data] of Object.entries(raw)) {
      if (!path.startsWith("site/") || path.endsWith("/")) continue;
      const target = join(dir, path);
      if (!normalize(target).startsWith(site + sep)) throw new Error(`release zip entry outside site/: ${path}`);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, data);
    }
    if (!Object.keys(raw).some((p) => p.startsWith("site/"))) throw new Error(`release v${version} has no site/`);
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return { dir, site };
}
