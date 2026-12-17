// tg self-update — an installed tg (pnpm add -g github:…) moves to the newest GitHub release.
// It follows releases, not main: `tg install` and `tg web` use the release of their own version.
import { spawnSync } from "node:child_process";
import { gt, valid } from "semver";
import { INSTALLED, packageVersion, register, type Args, type Out } from "./registry.ts";
import { UPSTREAM } from "./release.ts";

export interface SelfUpdateDeps {
  current: string;
  latest: (repo: string) => Promise<string>;
  /** Runs `pnpm add --global <spec>`; its exit code. */
  install: (spec: string, quiet: boolean) => number;
}

/** The version of the newest release of `repo` (its tag without the `v`). A GITHUB_TOKEN (or GH_TOKEN) lifts the API's rate limit for anonymous callers. */
export async function latestRelease(repo: string, get: typeof fetch = fetch, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  const r = await get(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "tinkerglass-cli", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) {
    const limited = !token && (r.status === 403 || r.status === 429) ? " (rate limited? set GITHUB_TOKEN)" : "";
    throw new Error(`cannot read the latest release of ${repo}: HTTP ${r.status}${limited}`);
  }
  const tag = ((await r.json()) as { tag_name?: string }).tag_name ?? "";
  const version = valid(tag.replace(/^v/, ""));
  if (!version) throw new Error(`the latest release of ${repo} has a tag that is no version: ${JSON.stringify(tag)}`);
  return version;
}

function pnpmAdd(spec: string, quiet: boolean): number {
  const r = spawnSync("pnpm", ["add", "--global", spec], { stdio: quiet ? "ignore" : "inherit", shell: process.platform === "win32" });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new Error("pnpm not found on PATH: install it from https://pnpm.io/installation");
  return r.status ?? 1;
}

export async function selfUpdate(a: Args, out: Out, d: SelfUpdateDeps): Promise<number> {
  const repo = typeof a.flags.get("repo") === "string" ? String(a.flags.get("repo")) : UPSTREAM;
  const latest = await d.latest(repo);
  if (!gt(latest, d.current)) {
    out(`tinkerglass ${d.current} is up to date (latest release: ${latest})`, { ok: true, current: d.current, latest, updated: false });
    return 0;
  }
  if (a.flags.has("check")) {
    out(`update available: ${d.current} → ${latest} (tg self-update installs it)`, { ok: true, current: d.current, latest, updated: false, available: true });
    return 0;
  }
  if (!a.json) out(`update available: ${d.current} → ${latest}`);
  if (d.install(`github:${repo}#v${latest}`, a.json) !== 0) throw new Error(`pnpm could not install tinkerglass ${latest}`);
  out(`updated ${d.current} → ${latest}`, { ok: true, current: d.current, latest, updated: true });
  return 0;
}

register("self-update", {
  summary: "update an installed tg (pnpm add -g) to the newest GitHub release; --check: only say whether there is one; nothing is done when already current",
  usage: "tg self-update [--check] [--repo=owner/name]",
  run: (a, out) => {
    if (!INSTALLED) throw new Error("tg self-update is for an installed tg (pnpm add -g github:tinkerglass-org/tinkerglass); a checkout updates with git pull");
    return selfUpdate(a, out, { current: packageVersion(), latest: (repo) => latestRelease(repo), install: pnpmAdd });
  },
});
