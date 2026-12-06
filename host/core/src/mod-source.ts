import type { Manifest } from "./manifest.ts";

/** A mod repository; any name. The mod ID comes from the release's mod.json only. */
export interface ModSource {
  owner: string;
  repo: string;
  url: string;
}

export const FORGE_TYPES = ["github", "forgejo", "gitlab"] as const;
export type ForgeType = typeof FORGE_TYPES[number];
export const DEFAULT_FORGE_TYPES: Record<string, ForgeType> = {
  "github.com": "github", "codeberg.org": "forgejo", "gitlab.com": "gitlab",
};

export function isForgeType(value: unknown): value is ForgeType {
  return typeof value === "string" && FORGE_TYPES.some((type) => type === value);
}

export function modReleaseUrl(source: ModSource, forge: ForgeType, tag: string): string {
  return `${source.url}${forge === "gitlab" ? "/-/releases/" : "/releases/tag/"}${encodeURIComponent(tag)}`;
}

const REPO = /^[a-z0-9_][a-z0-9._-]{0,99}$/;

function repoName(name: string): string {
  const repo = name.replace(/\.git$/i, "").toLowerCase();
  if (!REPO.test(repo) || repo.includes("..")) throw new Error("invalid repository name");
  return repo;
}

export type GitHubModSource = ModSource;

/** Canonical repository identity; the proxy decides which forge hosts are permitted. */
export function modSource(input: string): ModSource {
  let url: URL;
  try { url = new URL(input); } catch { throw new Error("invalid repository URL"); }
  const host = url.hostname;
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash ||
      !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host))
    throw new Error("expected an HTTPS forge repository URL");
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 2 || parts.length > 9 ||
      !parts.slice(0, -1).every((part) => /^[a-z0-9][a-z0-9._-]{0,99}$/i.test(part) && !part.includes("..")))
    throw new Error("invalid repository owner");
  const owner = parts.slice(0, -1).join("/").toLowerCase();
  const repo = repoName(parts.at(-1)!);
  return { owner, repo, url: `https://${host}/${owner}/${repo}` };
}

/** GitHub repository names are case-insensitive; the canonical form is lowercase. */
export function githubModSource(input: string): GitHubModSource {
  let url: URL;
  try { url = new URL(input); } catch { throw new Error("invalid GitHub repository URL"); }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password || url.search || url.hash)
    throw new Error("expected an HTTPS github.com repository URL");
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 2 || !/^[a-z0-9-]+$/i.test(parts[0]))
    throw new Error("expected a GitHub owner and repository");
  const owner = parts[0].toLowerCase();
  const repo = repoName(parts[1]);
  return { owner, repo, url: `https://github.com/${owner}/${repo}` };
}

export function validateModSource(source: ModSource, manifest: Manifest): void {
  void source;
  if (manifest.schema !== 3) throw new Error("external mods require manifest schema 3");
}

export const sameModSource = (a: ModSource, b: ModSource) =>
  a.url === b.url && a.owner === b.owner && a.repo === b.repo;
