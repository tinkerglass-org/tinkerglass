// The background mod's generator, built for this machine (driver.c), shared by the tests and
// the preview. Compiled with the flags mod.json gives the goggles' build that matter for the
// pixels (no fused multiply-add), so the bytes are the ones the goggles write.
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MOD = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Compile the driver into `dir`; returns a function that runs commands (tab-separated
 *  fields) and returns the answer lines of each. */
export function buildDriver(dir: string): (...cmds: string[][]) => string[][] {
  const bin = join(dir, "background-driver");
  execFileSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-ffp-contract=off", "-fno-math-errno",
    "-o", bin, join(MOD, "test/driver.c"), join(MOD, "gen.c"), join(MOD, "jpeg.c")], { stdio: "inherit" });
  return (...cmds) => {
    const out = execFileSync(bin, { input: cmds.map((c) => c.join("\t")).join("\n") + "\n" }).toString();
    return out.split("--\n").slice(0, -1).map((b) => b.split("\n").filter(Boolean));
  };
}
