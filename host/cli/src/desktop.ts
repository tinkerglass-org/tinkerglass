// `tg dev desktop` — stage or verify the Electron desktop wrapper reusing the normal npm package.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { DEV, register, ROOT } from "./registry.ts";

register(`${DEV}desktop`, {
  summary: "stage the Electron desktop app reusing out/npm (--check-only verifies bundling without a built site)",
  usage: "tg dev desktop [--check-only] [--npm=<dir>] [--out=<dir>]",
  run: (a, out) => {
    const args = [join(ROOT, "host/desktop/build.mjs")];
    if (a.flags.has("check-only")) args.push("--check-only");
    const npm = a.flags.get("npm");
    if (typeof npm === "string") args.push(`--npm=${npm}`);
    const dest = a.flags.get("out");
    if (typeof dest === "string") args.push(`--out=${dest}`);
    const r = spawnSync(process.execPath, args, { cwd: ROOT, stdio: "inherit" });
    if (r.status !== 0) return r.status ?? 1;
    out("desktop build finished", { ok: true });
    return 0;
  },
});
