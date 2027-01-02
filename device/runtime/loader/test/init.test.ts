// The loader's breadcrumb (run/breadcrumb) after the modules' inits, in a process named dji_glasses:
// tgd names the suspect of a start that never becomes healthy from it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";
import { fileURLToPath } from "node:url";

const { after, before, test } = linuxC;

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = tmpDir("loader-init-");
const UI = join(TMP, "dji_glasses"), so = (name: string) => join(TMP, `${name}.so`);

before(() => {
  const cc = ["-DTG_HOST", "-O1", "-Wall", "-Wextra", "-Werror", "-Wno-format-truncation", "-std=gnu11",
    "-I", resolve(HERE, "../../../sdk"), "-I", resolve(HERE, "../../common")];
  const lib = ["-shared", "-fPIC", "-fvisibility=hidden"];
  execFileSync("cc", [...cc, ...lib, "-o", so("loader"), resolve(HERE, "../loader.c"), resolve(HERE, "../../common/tgc.c"), "-ldl", "-lpthread"]);
  for (const [name, rc] of [["good", 0], ["bad", -1], ["worse", -1]] as const)
    execFileSync("cc", [...cc, ...lib, "-o", so(name), "-x", "c", "-"],
      { input: `#include "tg.h"\nTG_MOD("${name}");\n__attribute__((visibility("default"))) int tg_mod_init(const tg_host *h) { (void)h; return ${rc}; }\n` });
  execFileSync("cc", ["-o", UI, "-x", "c", "-"], { input: "int main(void) { return 0; }\n" });
});
after(() => rmSync(TMP, { recursive: true, force: true }));

function breadcrumb(...mods: string[]) {
  const root = mkdtempSync(join(TMP, "root-"));
  for (const d of ["run", "log"]) mkdirSync(join(root, "data/tinkerglass", d), { recursive: true });
  execFileSync(UI, { env: { ...process.env, TG_ROOT: root, TG_EXPECT: String(mods.length), LD_PRELOAD: ["loader", ...mods].map(so).join(":") } });
  return readFileSync(join(root, "data/tinkerglass/run/breadcrumb"), "utf8");
}

test("every module started", () => {
  assert.equal(breadcrumb("good"), "done\n");
});

test("the first module that refuses to start is named, whatever starts after it", () => {
  assert.equal(breadcrumb("good", "bad", "worse", "good"), `refused ${so("bad")}\n`);
});
