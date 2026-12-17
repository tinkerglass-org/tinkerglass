// The commit a working tree is at, read from .git itself: `tg web` without an NDK needs it to find the
// commit's CI bundle, and should not need the git program for that (it is the fallback for what is not read here).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const SHA = /^[0-9a-f]{40}$/;
const read = (p: string): string | undefined => (existsSync(p) ? readFileSync(p, "utf8").trim() : undefined);

/** The full SHA-1 of HEAD in the work tree `root`, or undefined when it is not one (or uses another hash). */
export function headCommit(root: string): string | undefined {
  let gitDir = join(root, ".git");
  if (!existsSync(gitDir)) return undefined;
  // a worktree or submodule has a .git file: "gitdir: <path>"
  if (statSync(gitDir).isFile()) {
    const target = /^gitdir: (.+)$/m.exec(readFileSync(gitDir, "utf8"))?.[1];
    if (!target) return undefined;
    gitDir = isAbsolute(target) ? target : resolve(root, target);
  }
  // a linked worktree keeps its HEAD here but its branches and packed refs in the main git dir
  const common = read(join(gitDir, "commondir"));
  const commonDir = common ? resolve(gitDir, common) : gitDir;
  let head = read(join(gitDir, "HEAD"));
  // a ref may point at another ref; git stops after a few
  for (let depth = 0; head && depth < 6; depth++) {
    if (SHA.test(head)) return head;
    const ref = /^ref: (.+)$/.exec(head)?.[1];
    if (!ref) return undefined;
    const loose = [gitDir, commonDir].map((dir) => read(join(dir, ref))).find((v) => v !== undefined);
    if (loose !== undefined) { head = loose; continue; }
    const packed = read(join(commonDir, "packed-refs"))?.split("\n").find((l) => l.endsWith(` ${ref}`));
    return packed && SHA.test(packed.split(" ")[0]) ? packed.split(" ")[0] : undefined;
  }
  return undefined;
}

/** `headCommit`, and for a layout it cannot read (reftable) the git program, when there is one. */
export function resolveHead(root: string): string | undefined {
  const direct = headCommit(root);
  if (direct) return direct;
  try {
    const sha = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return SHA.test(sha) ? sha : undefined;
  } catch { return undefined; }
}
