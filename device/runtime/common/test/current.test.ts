// tgc_current_dir validation and fallback, tgc_join bounds, tgc_legacy_data's G2 guard, and loader
// host_path_for's output bound. Compiled with the default (Goggles 3) header and the zv900 one.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";
import { genHeader } from "../../../../host/cli/src/gen.ts";

const { before, after, test } = linuxC;
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../..");
const TMP = tmpDir("current-");
const DEFAULT = join(TMP, "current-default"), G2 = join(TMP, "current-g2");

before(() => {
  const sdk = join(REPO, "device/sdk"), common = join(REPO, "device/runtime/common");
  const flags = ["-DTG_HOST", "-O1", "-Wall", "-Wextra", "-Werror", "-Wno-unused-parameter", "-Wno-format-truncation",
    "-std=gnu11", "-I", sdk, "-I", common];
  const g2Header = join(TMP, "g2-contract.h");
  writeFileSync(g2Header, genHeader("zv900"));
  for (const [bin, extra] of [[DEFAULT, []], [G2, ["-include", g2Header]]] as const) {
    execFileSync("cc", [...flags, ...extra, "-o", bin, join(HERE, "current_driver.c"), join(common, "tgc.c"), "-ldl", "-lpthread"]);
  }
});
after(() => rmSync(TMP, { recursive: true, force: true }));

function root(): string {
  return mkdtempSync(join(TMP, "root-"));
}
function run(bin: string, dir: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return execFileSync(bin, args, { env: { ...process.env, TG_ROOT: dir, ...env }, encoding: "utf8" }).trim();
}

test("TG_CURRENT_DIR: absolute contract paths pass, empty/relative/oversized fall back", () => {
  const dir = root();
  for (const [bin, fallback] of [[DEFAULT, "/vendor/tinkerglass/current"], [G2, "/data/tinkerglass/current"]] as const) {
    assert.equal(run(bin, dir, ["current"]), fallback);
    assert.equal(run(bin, dir, ["current"], { TG_CURRENT_DIR: "" }), fallback);
    assert.equal(run(bin, dir, ["current"], { TG_CURRENT_DIR: "relative/path" }), fallback);
    assert.equal(run(bin, dir, ["current"], { TG_CURRENT_DIR: `/${"x".repeat(300)}` }), fallback);
    assert.equal(run(bin, dir, ["current"], { TG_CURRENT_DIR: "/data/tinkerglass/v1-abc" }), "/data/tinkerglass/v1-abc");
  }
});

test("tgc_join refuses a joined path longer than TGC_PATH_MAX and clears the output", () => {
  const dir = root();
  assert.match(run(DEFAULT, dir, ["join", "x".repeat(600)]), /^null \[\]$/);
  assert.equal(run(DEFAULT, dir, ["join", "v1"], {}), `ok [${dir}/data/v1]`);
});

test("loader host_path_for follows TG_CURRENT_DIR and checks the output buffer", () => {
  const dir = root();
  const path = (out: string) => {
    const i = out.indexOf(" ");
    return { n: Number(out.slice(0, i)), path: out.slice(i + 1) };
  };
  for (const [out, want] of [
    [run(DEFAULT, dir, ["path", "files", "512"]), `${dir}/vendor/tinkerglass/current/core`],
    [run(G2, dir, ["path", "files", "512"]), `${dir}/data/tinkerglass/current/core`],
    [run(G2, dir, ["path", "files", "512"], { TG_CURRENT_DIR: "/data/tinkerglass/v1-abc" }), `${dir}/data/tinkerglass/v1-abc/core`],
    [run(G2, dir, ["path", "config", "512"]), `${dir}/data/tinkerglass/config/core.display.conf`],
  ] as const) {
    const got = path(out);
    assert.equal(got.path, want);
    assert.equal(got.n, Buffer.byteLength(want));
  }
  assert.equal(run(G2, dir, ["path", "files", "5"]), "-1");
  assert.equal(run(G2, dir, ["path", "files", "0"]), "-1");
});

test("mod settings schema is read from the resolved current directory", () => {
  const dir = root();
  const schema = "tinkerglass-settings\t1\nmod\tdemo\tDemo\nbool\tdemo\ton\t1\tOn\n";
  const custom = join(dir, "custom");
  mkdirSync(custom, { recursive: true });
  writeFileSync(join(custom, "settings"), schema);
  assert.equal(run(DEFAULT, dir, ["cfg"], { TG_CURRENT_DIR: "/custom" }), "1 1");
  const g2cur = join(dir, "data/tinkerglass/current");
  mkdirSync(g2cur, { recursive: true });
  writeFileSync(join(g2cur, "settings"), schema);
  assert.equal(run(G2, dir, ["cfg"]), "1 1", "G2 fallback current");
});

test("tgc_legacy_data is disabled for the data layout and still maps 0.3.0's /data/vendor tree on G3", () => {
  const dir = root();
  mkdirSync(join(dir, "data/vendor/tinkerglass/state"), { recursive: true });
  assert.equal(run(DEFAULT, dir, ["legacy"]), `1 ${dir}/data/vendor/tinkerglass/state/armed`);
  assert.equal(run(G2, dir, ["legacy"]), `0 ${dir}/data/tinkerglass/state/armed`);
});
