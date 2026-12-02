import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { device } from "../../core/src/contract.ts";
import { FORGE_TYPES, modSource, type ForgeType } from "../../core/src/mod-source.ts";

export interface ForgeConfig { type: ForgeType; api: string; }
export interface Yank { source: string; tag?: string; reason?: string; }
export interface ProxyConfig {
  forges: Map<string, ForgeConfig>;
  yanked: Yank[];
  refreshSeconds: number;
  maxArchiveBytes: number;
  uploadToken?: string;
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function noUnknown(value: Record<string, unknown>, keys: string[], where: string) {
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`unknown ${where} key ${key}`);
}

export const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

export function defaultApi(type: ForgeType, host: string): string {
  if (type === "github") return host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`;
  return `https://${host}/api/${type === "gitlab" ? "v4" : "v1"}`;
}

export function defaultDir(env: Record<string, string | undefined>): string {
  const xdg = env.XDG_CACHE_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(env.HOME || homedir(), ".cache");
  return join(base, "tinkerglass", "mods");
}

export function readConfigFile(file: string): unknown {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { throw new Error(`cannot read proxy config ${file}`); }
  try { return JSON.parse(text); } catch { throw new Error(`proxy config ${file} is not valid JSON`); }
}

export function parseConfig(value: unknown, env: Record<string, string | undefined> = {}): ProxyConfig {
  if (value === undefined) value = {};
  if (!object(value)) throw new Error("proxy config must be a JSON object");
  noUnknown(value, ["forges", "yanked", "refreshSeconds", "maxArchiveBytes", "uploadToken"], "config");
  const forges = new Map<string, ForgeConfig>(Object.entries({
    "github.com": "github", "codeberg.org": "forgejo", "gitlab.com": "gitlab",
  } as const).map(([host, type]) => [host, { type, api: defaultApi(type, host) }]));
  if (value.forges !== undefined) {
    if (!object(value.forges)) throw new Error("config forges must be an object");
    for (const [rawHost, entry] of Object.entries(value.forges)) {
      const host = rawHost.toLowerCase();
      if (!HOST.test(host)) throw new Error(`invalid forge host ${rawHost}`);
      if (!object(entry)) throw new Error(`forge ${host} must be an object`);
      noUnknown(entry, ["type", "api"], `forge ${host}`);
      const type = FORGE_TYPES.find((t) => t === entry.type);
      if (!type) throw new Error(`forge ${host} needs type github, forgejo or gitlab`);
      let api = defaultApi(type, host);
      if (entry.api !== undefined) {
        let url: URL;
        try { url = new URL(String(entry.api)); } catch { throw new Error(`forge ${host} api is not a URL`); }
        if (typeof entry.api !== "string" || url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
          throw new Error(`forge ${host} api must be an HTTPS URL without credentials`);
        api = url.href.replace(/\/$/, "");
      }
      forges.set(host, { type, api });
    }
  }
  const yanked: Yank[] = [];
  if (value.yanked !== undefined) {
    if (!Array.isArray(value.yanked)) throw new Error("config yanked must be an array");
    for (const entry of value.yanked) {
      if (!object(entry)) throw new Error("yanked entries must be objects");
      noUnknown(entry, ["source", "tag", "reason"], "yanked");
      if (typeof entry.source !== "string") throw new Error("yanked entry needs a source");
      if (entry.tag !== undefined && typeof entry.tag !== "string") throw new Error("yanked tag must be a string");
      if (entry.reason !== undefined && typeof entry.reason !== "string") throw new Error("yanked reason must be a string");
      yanked.push({
        source: modSource(entry.source).url,
        ...(entry.tag !== undefined ? { tag: entry.tag } : {}),
        ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
      });
    }
  }
  const refreshSeconds = value.refreshSeconds ?? 3600;
  if (typeof refreshSeconds !== "number" || !Number.isSafeInteger(refreshSeconds) || refreshSeconds < 0)
    throw new Error("config refreshSeconds must be a non-negative integer");
  const maxArchiveBytes = value.maxArchiveBytes ?? device.limits.ram_bytes;
  if (typeof maxArchiveBytes !== "number" || !Number.isSafeInteger(maxArchiveBytes) || maxArchiveBytes <= 0 ||
      maxArchiveBytes > device.limits.ram_bytes)
    throw new Error(`config maxArchiveBytes must be 1..${device.limits.ram_bytes}`);
  const uploadToken = value.uploadToken ?? env.TG_PROXY_UPLOAD_TOKEN;
  if (uploadToken !== undefined && (typeof uploadToken !== "string")) throw new Error("config uploadToken must be a string");
  return { forges, yanked, refreshSeconds, maxArchiveBytes, ...(uploadToken ? { uploadToken } : {}) };
}
