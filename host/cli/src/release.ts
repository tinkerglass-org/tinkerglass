// What an installed copy (no checkout to build from) uses instead: its own version's GitHub release.
// release.yml attaches tinkerglass-<version>.zip to the tag v<version>: the device bundle plus the built
// site (host/release/pack-release.mjs). A version without a release (an unreleased main) falls back to the
// latest successful CI build of main, with a warning: its artifacts need `gh` and a login.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize, sep } from "node:path";
import { unzipSync } from "fflate";
import { readBundle, type Bundle } from "../../core/src/bundle.ts";

export const UPSTREAM = "tinkerglass-org/tinkerglass";

export interface Deps {
  get?: typeof fetch;
  /** Runs `gh` with these arguments; its output. */
  gh?: (args: string[]) => string;
  warn?: (s: string) => void;
}

class ReleaseMissing extends Error {}

/** Downloads the release's zip (a public asset: no `gh`, no login) into a fresh temp dir. */
async function download(version: string, repo: string, get: typeof fetch): Promise<{ dir: string; zip: string }> {
  const name = `tinkerglass-${version}.zip`;
  const url = `https://github.com/${repo}/releases/download/v${version}/${name}`;
  const r = await get(url, { signal: AbortSignal.timeout(120000) });
  if (r.status === 404) {
    // a published release that lacks the asset is broken, not unreleased: no switch to another channel then
    const tag = await get(`https://github.com/${repo}/releases/tag/v${version}`, { method: "HEAD", signal: AbortSignal.timeout(30000) }).catch(() => undefined);
    if (tag?.ok) throw new Error(`release v${version} of ${repo} exists but has no ${name} (HTTP 404: ${url})`);
    throw new ReleaseMissing(`no release v${version} with ${name} in ${repo} (HTTP 404: ${url})`);
  }
  if (!r.ok) throw new Error(`cannot download ${name} from ${repo}: HTTP ${r.status}: ${url}`);
  const dir = mkdtempSync(join(tmpdir(), "tg-release-"));
  const zip = join(dir, name);
  writeFileSync(zip, new Uint8Array(await r.arrayBuffer()));
  return { dir, zip };
}

const runGh = (args: string[]) => {
  try { return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
  catch (e) {
    const err = e as NodeJS.ErrnoException & { stderr?: string };
    throw new Error(err.code === "ENOENT" ? "gh not found (https://cli.github.com)" : err.stderr?.trim() || err.message);
  }
};

/** An artifact ("bundle" or "site") of the latest successful CI run on main, in a fresh temp dir. */
function latestCi(name: "bundle" | "site", repo: string, missing: ReleaseMissing, deps: Deps): { dir: string; sha: string } {
  const gh = deps.gh ?? runGh;
  try {
    const [run] = JSON.parse(gh(["run", "list", "-R", repo, "--workflow", "ci.yml", "--branch", "main", "--event", "push",
      "--status", "success", "--limit", "1", "--json", "databaseId,headSha"])) as { databaseId: number; headSha: string }[];
    if (!run) throw new Error("no successful CI run on main");
    const dir = mkdtempSync(join(tmpdir(), "tg-ci-"));
    try { gh(["run", "download", String(run.databaseId), "-R", repo, "-n", name, "-D", dir]); }
    catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
    return { dir, sha: run.headSha };
  } catch (e) {
    throw new Error(`${missing.message}; nor could the latest CI build of main be used: ${(e as Error).message}`);
  }
}

const warnFallback = (deps: Deps, version: string, repo: string, sha: string, built: string) =>
  deps.warn?.(`warning: no release v${version} in ${repo}; using the latest successful CI build of main instead (${sha.slice(0, 8)}, version ${built}), which may not match this tg`);

/** The release's bundle, which must be of exactly this version; without a release, the latest CI build of main. */
export async function releaseBundle(version: string, repo: string, deps: Deps = {}): Promise<Bundle> {
  const source = repo === UPSTREAM ? "official" : "local";
  let got: { dir: string; zip: string };
  try { got = await download(version, repo, deps.get ?? fetch); }
  catch (e) {
    if (!(e instanceof ReleaseMissing)) throw e;
    const ci = latestCi("bundle", repo, e, deps);
    try {
      const file = readdirSync(ci.dir).find((f) => f.endsWith(".zip"));
      if (!file) throw new Error("the CI run has no bundle artifact");
      const bundle = await readBundle(new Uint8Array(readFileSync(join(ci.dir, file))), "preview");
      warnFallback(deps, version, repo, ci.sha, bundle.meta.version);
      return bundle;
    } finally { rmSync(ci.dir, { recursive: true, force: true }); }
  }
  try {
    const bundle = await readBundle(new Uint8Array(readFileSync(got.zip)), source);
    if (bundle.meta.version !== version) throw new Error(`release v${version} holds a bundle of ${bundle.meta.version}`);
    return bundle;
  } finally { rmSync(got.dir, { recursive: true, force: true }); }
}

/** The release's site, unpacked; `dir` is a temp dir for the caller to remove. Without a release: the latest CI build of main's. */
export async function releaseSite(version: string, repo: string, deps: Deps = {}): Promise<{ dir: string; site: string; from: string }> {
  let got: { dir: string; zip: string };
  try { got = await download(version, repo, deps.get ?? fetch); }
  catch (e) {
    if (!(e instanceof ReleaseMissing)) throw e;
    const ci = latestCi("site", repo, e, deps);
    try {
      const embedded = join(ci.dir, "bundle/tinkerglass.zip");
      const built = (await readBundle(new Uint8Array(readFileSync(embedded)), "preview")).meta.version;
      warnFallback(deps, version, repo, ci.sha, built);
    } catch (err) {
      rmSync(ci.dir, { recursive: true, force: true });
      throw err;
    }
    return { dir: ci.dir, site: ci.dir, from: `the latest CI build of main (${ci.sha.slice(0, 8)})` };
  }
  const { dir, zip } = got;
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
  return { dir, site, from: `release v${version}` };
}
