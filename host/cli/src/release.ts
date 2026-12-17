// What an installed copy (no checkout to build from) uses instead: its own version's GitHub release.
// release.yml attaches tinkerglass-<version>.zip to the tag v<version>: the device bundle plus the built
// site (host/release/pack-release.mjs).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize, sep } from "node:path";
import { unzipSync } from "fflate";
import { readBundle, type Bundle } from "../../core/src/bundle.ts";

export const UPSTREAM = "tinkerglass-org/tinkerglass";

/** Downloads the release's zip (`gh`, for `repo` as `["-R", "owner/name"]`) into a fresh temp dir. */
function download(version: string, repo: string[]): { dir: string; zip: string } {
  const dir = mkdtempSync(join(tmpdir(), "tg-release-"));
  try {
    execFileSync("gh", ["release", "download", `v${version}`, ...repo, "-p", `tinkerglass-${version}.zip`, "-D", dir],
      { stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    const why = (e as { stderr?: Buffer }).stderr?.toString().trim() || (e as Error).message;
    throw new Error(`no release v${version} with tinkerglass-${version}.zip in ${repo[1] ?? "this repository"}: ${why}`);
  }
  const file = readdirSync(dir).find((f) => f.endsWith(".zip"));
  if (!file) { rmSync(dir, { recursive: true, force: true }); throw new Error(`release v${version} has no tinkerglass-${version}.zip`); }
  return { dir, zip: join(dir, file) };
}

/** The release's bundle, which must be of exactly this version. */
export async function releaseBundle(version: string, repo: string[]): Promise<Bundle> {
  const { dir, zip } = download(version, repo);
  try {
    const bundle = await readBundle(new Uint8Array(readFileSync(zip)), repo[1] === undefined || repo[1] === UPSTREAM ? "official" : "local");
    if (bundle.meta.version !== version) throw new Error(`release v${version} holds a bundle of ${bundle.meta.version}`);
    return bundle;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The release's site, unpacked; `dir` is a temp dir for the caller to remove. */
export async function releaseSite(version: string, repo: string[]): Promise<{ dir: string; site: string }> {
  const { dir, zip } = download(version, repo);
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
