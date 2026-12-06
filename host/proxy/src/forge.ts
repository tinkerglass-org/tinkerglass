import { MOD_RELEASE_ASSET } from "../../core/src/mod-release.ts";
import { MAX_BUNDLE_BYTES, MAX_BUNDLES } from "./attest.ts";
import type { ForgeConfig } from "./config.ts";
import { checkUrl, httpGet, ProxyError, type Fetched } from "./http.ts";
import type { ForgeType } from "../../core/src/mod-source.ts";

export interface ForgeRelease {
  tag: string;
  releaseId: number;
  assetId: number;
  size?: number;
  sha256?: string;
  download: string;
}

export interface Forge {
  type: ForgeType;
  host: string;
  release(path: string, tag?: string): Promise<ForgeRelease>;
  stars(path: string): Promise<number>;
  attestations(path: string, sha256: string): Promise<unknown[]>;
  get(url: string, accept: string, max?: number, limitStatus?: number): Promise<Fetched>;
  discover?(): Promise<{ path: string; stars: number }[]>;
}

export interface ForgeContext {
  fetch: typeof fetch;
  signal: AbortSignal;
  timeoutMs: number;
  env: Record<string, string | undefined>;
}

export const JSON_LIMIT = 2 * 1024 * 1024;
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export const tokenEnv = (host: string) => `TG_PROXY_TOKEN_${host.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

export function makeForge(host: string, config: ForgeConfig, ctx: ForgeContext): Forge {
  const api = config.api;
  const origins = new Set([new URL(api).origin, `https://${host}`]);
  const token = ctx.env[tokenEnv(host)] || (host === "github.com" ? ctx.env.GITHUB_TOKEN : undefined) || undefined;
  const header = config.type === "github" ? ["authorization", `Bearer ${token}`] as [string, string]
    : config.type === "forgejo" ? ["authorization", `token ${token}`] as [string, string]
    : ["private-token", token ?? ""] as [string, string];

  const get = (url: string, accept: string, max = JSON_LIMIT, limitStatus = 502, auth = true) =>
    httpGet(url, {
      fetch: ctx.fetch, signal: ctx.signal, timeoutMs: ctx.timeoutMs, accept, max, limitStatus,
      ...(auth && token && origins.has(checkUrl(url).origin) ? { auth: header } : {}),
    });

  async function json(url: string, notFound = "not found upstream"): Promise<unknown> {
    const res = await get(url, "application/json");
    if (res.status === 404) throw new ProxyError(404, notFound);
    if (res.status !== 200) throw new ProxyError(502, `forge answered HTTP ${res.status}`, true);
    try { return JSON.parse(new TextDecoder().decode(res.body)); } catch { throw new ProxyError(502, "forge sent invalid JSON"); }
  }

  const sizeOf = (value: unknown) => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new ProxyError(502, "invalid asset size");
    return value;
  };
  const shaOf = (value: unknown) => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value)) throw new ProxyError(502, "invalid asset digest");
    return value.slice(7);
  };

  const forge: Forge = {
    type: config.type, host, get,
    async release(path, tag) {
      if (config.type === "gitlab") {
        const project = `${api}/projects/${encodeURIComponent(path)}`;
        const r = await json(tag === undefined ? `${project}/releases/permalink/latest` : `${project}/releases/${encodeURIComponent(tag)}`, "release not found");
        if (!record(r) || typeof r.tag_name !== "string") throw new ProxyError(502, "invalid release response");
        if (r.upcoming_release === true) throw new ProxyError(422, "release is not stable");
        const links = record(r.assets) && Array.isArray(r.assets.links) ? r.assets.links : [];
        const found = links.filter((l) => record(l) && l.name === MOD_RELEASE_ASSET);
        if (found.length !== 1 || links.filter((l) => record(l)).length !== 1) throw new ProxyError(422, `release must have exactly one ${MOD_RELEASE_ASSET} asset`);
        const link = found[0] as Record<string, unknown>;
        const url = link.direct_asset_url ?? link.url;
        if (!id(link.id) || typeof url !== "string") throw new ProxyError(502, "invalid release asset");
        return { tag: r.tag_name, releaseId: link.id, assetId: link.id, download: url };
      }
      const base = `${api}/repos/${path}/releases`;
      const r = await json(tag === undefined ? `${base}/latest` : `${base}/tags/${encodeURIComponent(tag)}`, "release not found");
      if (!record(r) || typeof r.tag_name !== "string" || !id(r.id) || !Array.isArray(r.assets) ||
          typeof r.draft !== "boolean" || typeof r.prerelease !== "boolean")
        throw new ProxyError(502, "invalid release response");
      if (r.draft || r.prerelease) throw new ProxyError(422, "release is not stable");
      const all = r.assets.filter(record);
      const found = all.filter((a) => a.name === MOD_RELEASE_ASSET);
      if (found.length !== 1 || all.length !== 1) throw new ProxyError(422, `release must have exactly one ${MOD_RELEASE_ASSET} asset`);
      const asset = found[0];
      if (!id(asset.id) || (config.type === "github" && asset.state !== "uploaded"))
        throw new ProxyError(422, "release asset is not uploaded");
      const download = config.type === "github" ? `${api}/repos/${path}/releases/assets/${asset.id}` : asset.browser_download_url;
      if (typeof download !== "string") throw new ProxyError(502, "invalid release asset");
      return {
        tag: r.tag_name, releaseId: r.id, assetId: asset.id, download,
        ...(sizeOf(asset.size) !== undefined ? { size: sizeOf(asset.size)! } : {}),
        ...(shaOf(asset.digest) ? { sha256: shaOf(asset.digest)! } : {}),
      };
    },
    async stars(path) {
      const r = await json(config.type === "gitlab" ? `${api}/projects/${encodeURIComponent(path)}` : `${api}/repos/${path}`);
      const n = record(r) ? (config.type === "gitlab" ? r.star_count : config.type === "github" ? r.stargazers_count : r.stars_count) : undefined;
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new ProxyError(502, "invalid star count");
      return n;
    },
    async attestations(path, sha256) {
      if (config.type !== "github") return [];
      let next: string | undefined = `${api}/repos/${path}/attestations/sha256:${sha256}?per_page=100`;
      const seen = new Set<string>();
      const bundles: unknown[] = [];
      let bytes = 0;
      const add = (bundle: unknown) => {
        bytes += JSON.stringify(bundle).length;
        if (bundles.push(bundle) > MAX_BUNDLES || bytes > MAX_BUNDLE_BYTES) throw new ProxyError(413, "too many attestations");
      };
      for (let page = 0; next; page++) {
        if (page >= 10) throw new ProxyError(502, "too many attestation pages");
        if (seen.has(next)) throw new ProxyError(502, "attestation pagination loop");
        seen.add(next);
        const res = await get(next, "application/json");
        if (res.status === 404 && page === 0) return [];
        if (res.status !== 200) throw new ProxyError(502, `forge answered HTTP ${res.status}`);
        let body: unknown;
        try { body = JSON.parse(new TextDecoder().decode(res.body)); } catch { throw new ProxyError(502, "forge sent invalid JSON"); }
        if (!record(body) || !Array.isArray(body.attestations)) throw new ProxyError(502, "invalid attestation response");
        for (const item of body.attestations) {
          if (!record(item)) throw new ProxyError(502, "invalid attestation entry");
          if (item.bundle !== undefined && item.bundle !== null) add(item.bundle);
          else if (typeof item.bundle_url === "string") {
            const file = await get(item.bundle_url, "application/json", MAX_BUNDLE_BYTES, 413, false);
            if (file.status !== 200) throw new ProxyError(502, `bundle download answered HTTP ${file.status}`);
            try { add(JSON.parse(new TextDecoder().decode(file.body))); }
            catch (error) { if (error instanceof ProxyError) throw error; throw new ProxyError(502, "invalid bundle JSON"); }
          } else throw new ProxyError(502, "attestation entry has no bundle");
        }
        const link = /<([^>]+)>\s*;\s*rel="?next"?/.exec(res.headers.get("link") ?? "");
        next = link ? new URL(link[1], res.url).href : undefined;
      }
      return bundles;
    },
  };
  if (config.type === "github") {
    forge.discover = async () => {
      const out: { path: string; stars: number }[] = [];
      for (let page = 1; page <= 10; page++) {
        const q = encodeURIComponent("topic:tinkerglass-mod archived:false");
        const r = await json(`${api}/search/repositories?q=${q}&sort=stars&order=desc&per_page=100&page=${page}`);
        if (!record(r) || !Array.isArray(r.items)) throw new ProxyError(502, "invalid search response");
        for (const item of r.items) {
          if (!record(item) || typeof item.full_name !== "string" || item.archived === true) continue;
          out.push({ path: item.full_name.toLowerCase(), stars: typeof item.stargazers_count === "number" ? item.stargazers_count : 0 });
        }
        if (r.items.length < 100) break;
      }
      return out;
    };
  }
  return forge;
}
