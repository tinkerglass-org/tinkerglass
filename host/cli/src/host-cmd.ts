// `tg host ...` — inspect, clean, link and run cached per-mod host binaries and ESM host modules.
import {
  cleanHostCache,
  hostCacheDir,
  linkLocalHostArtifact,
  listCachedHostArtifacts,
  runCachedModCli,
} from "./host-runtime.ts";
import { register } from "./registry.ts";

register("host", {
  summary: "manage cached mod host companions and CLI modules (list, clean, link, run)",
  usage: "tg host list | clean [<mod>] | link <mod> <file> [--version=<v>] [--args=a,b] [--health=/path] [--embed-path=/path] | run <mod> [-- <args...>]",
  run: async (a, out) => {
    const sub = a.pos.shift() ?? "list";
    if (sub === "list") {
      const items = listCachedHostArtifacts();
      if (!items.length) {
        out(`no cached mod host artifacts (${hostCacheDir()})`, { ok: true, cacheDir: hostCacheDir(), artifacts: [] });
        return 0;
      }
      const lines = items.map((x) => `${x.modId} ${x.version} [${x.kind}/${x.platformKey}] ${x.asset} sha256:${x.sha256.slice(0, 12)}`);
      out(lines.join("\n"), { ok: true, cacheDir: hostCacheDir(), artifacts: items });
      return 0;
    }
    if (sub === "clean") {
      const modId = a.pos[0];
      const removed = cleanHostCache({ modId });
      out(removed ? `cleaned ${modId ?? "all cached host artifacts"}` : "nothing to clean", { ok: true, removed });
      return 0;
    }
    if (sub === "link") {
      const modId = a.pos.shift();
      const file = a.pos.shift();
      if (!modId || !file) throw new Error("usage: tg host link <mod> <file> [--version=<v>] [--args=a,b] [--health=/path] [--embed-path=/path]");
      const version = typeof a.flags.get("version") === "string" ? String(a.flags.get("version")) : "0.0.0-local";
      const kind = file.endsWith(".mjs") ? "module" : "bin";
      const argsFlag = a.flags.get("args");
      const healthFlag = a.flags.get("health");
      const embedFlag = a.flags.get("embed-path");
      const ui = kind === "bin" && typeof healthFlag === "string"
        ? {
          args: typeof argsFlag === "string" ? argsFlag.split(",").filter(Boolean) : [],
          health: healthFlag,
          ...(typeof embedFlag === "string" ? { embed_path: embedFlag } : {}),
        }
        : undefined;
      const linked = await linkLocalHostArtifact({ modId, version, kind, path: file, ui });
      out(`linked ${modId} ${version} [${kind}] -> ${linked.targetPath}`, { ok: true, ...linked });
      return 0;
    }
    if (sub === "run") {
      const modId = a.pos.shift();
      if (!modId) throw new Error("usage: tg host run <mod> [-- <args...>]");
      const code = await runCachedModCli(modId, a.pos);
      if (code === null) throw new Error(`no cached host binary or module for mod "${modId}"`);
      return code;
    }
    throw new Error(`unknown host subcommand: ${sub} (use list, clean, link, or run)`);
  },
});
