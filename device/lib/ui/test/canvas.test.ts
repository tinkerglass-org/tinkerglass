// tg_ui_open_canvas on the host: fonts and a transparent canvas, nothing taken. Run: pnpm test
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";

const { after, before, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const TMP = tmpDir("tg-canvas-");
const BIN = join(TMP, "canvas");
const PANE = join(TMP, "pane");

before(() => {
  for (const [bin, src] of [[BIN, "canvas_test.c"], [PANE, "pane_test.c"]]) {
    execFileSync("cc", [
      "-DTG_HOST", "-O1", "-Wall", "-Wextra", "-Werror", "-Wno-unused-parameter", "-Wno-format-truncation", "-std=gnu11",
      "-I", join(REPO, "device/sdk"), "-I", join(REPO, "device/runtime/common"), "-I", join(REPO, "device/lib/ui"),
      "-o", bin, join(REPO, "device/lib/ui/test", src), join(REPO, "device/lib/ui/ui.c"),
      join(REPO, "device/lib/ui/draw.c"), join(REPO, "device/runtime/common/tgc.c"), "-lm", "-lpthread",
    ], { stdio: "inherit" });
  }
});
after(() => rmSync(TMP, { recursive: true, force: true }));

test("a canvas starts transparent, draws with the fonts, presents nothing and takes nothing", () => {
  const root = join(TMP, "root"), run = join(root, "data/tinkerglass/run");
  mkdirSync(join(run, "display"), { recursive: true });
  mkdirSync(join(root, "data/tinkerglass/log"), { recursive: true });
  const p = spawnSync(BIN, [], {
    env: { ...process.env, TG_ROOT: root, TG_RUN_ROOT: run, TG_UI_FONTS: join(REPO, "device/lib/ui/font") },
    encoding: "utf8",
  });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  // straight alpha over transparency keeps the colour's own alpha (the overlay card premultiplies)
  assert.equal(p.stdout, "palette=5fd4c4/112233 corner=40/20 styled=0/1 invalid=0\nblank=0 text_w=1 drawn=1 half_alpha=128 present=-1 key=1\noutline_diffs=0\n");
  assert.deepEqual(readdirSync(join(run, "display")), [], "no lease, no popup");
});

test("no fonts: NULL", () => {
  const p = spawnSync(BIN, [], { env: { ...process.env, TG_ROOT: TMP, TG_UI_FONTS: join(TMP, "none") }, encoding: "utf8" });
  assert.equal(p.status, 1);
  assert.equal(p.stdout, "open failed\n");
});

test("fonts come from TG_CURRENT_DIR when set, else the contract's current directory", () => {
  const makeRoot = (name: string, currentPath: string, fonts: boolean) => {
    const root = join(TMP, name);
    mkdirSync(join(root, "data/tinkerglass/run/display"), { recursive: true });
    mkdirSync(join(root, "data/tinkerglass/log"), { recursive: true });
    if (fonts) {
      mkdirSync(join(root, currentPath, "lib"), { recursive: true });
      symlinkSync(join(REPO, "device/lib/ui/font"), join(root, currentPath, "lib/ui"), "dir");
    }
    const env: NodeJS.ProcessEnv = { ...process.env, TG_ROOT: root, TG_RUN_ROOT: join(root, "data/tinkerglass/run") };
    delete env.TG_UI_FONTS;
    delete env.TG_CURRENT_DIR;
    return { env };
  };
  const base = makeRoot("current-default-", "vendor/tinkerglass/current", true);
  const p0 = spawnSync(BIN, [], { env: base.env, encoding: "utf8" });
  assert.equal(p0.status, 0, p0.stdout + p0.stderr);

  const current = "/data/tinkerglass/current";
  const override = makeRoot("current-override-", current, true);
  const p1 = spawnSync(BIN, [], { env: { ...override.env, TG_CURRENT_DIR: current }, encoding: "utf8" });
  assert.equal(p1.status, 0, p1.stdout + p1.stderr);

  // the override is used instead of the contract's directory, which has the fonts here
  const wrong = makeRoot("current-wrong-", "vendor/tinkerglass/current", true);
  const p2 = spawnSync(BIN, [], { env: { ...wrong.env, TG_CURRENT_DIR: current }, encoding: "utf8" });
  assert.equal(p2.status, 1);
  assert.equal(p2.stdout, "open failed\n");
});

test("a popup opened while core.display clears stale lock files keeps its own", () => {
  const root = join(TMP, "race"), run = join(root, "data/tinkerglass/run");
  mkdirSync(join(run, "display"), { recursive: true });
  mkdirSync(join(root, "data/tinkerglass/log"), { recursive: true });
  const p = spawnSync(BIN, ["race"], {
    env: { ...process.env, TG_ROOT: root, TG_RUN_ROOT: run, TG_UI_FONTS: join(REPO, "device/lib/ui/font") },
    encoding: "utf8",
  });
  assert.equal(p.stdout, "quiet=held removed=held checked=held taken=refused\n", p.stderr);
});

test("scroll mode: sel is how many rows are above, none while the rail has the keys; the rest is counted", () => {
  const root = join(TMP, "pane-root");
  mkdirSync(join(root, "data/tinkerglass/run/display"), { recursive: true });
  const p = spawnSync(PANE, [], { env: { ...process.env, TG_ROOT: root, TG_UI_FONTS: join(REPO, "device/lib/ui/font") }, encoding: "utf8" });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  const m = /^rail=(\d+) ((?:\d+ ?)+) fits=(\d+)$/.exec(p.stdout.trim());
  assert.ok(m, p.stdout);
  const hidden = +m[1], bySel = m[2].trim().split(" ").map(Number);
  assert.ok(hidden > 0 && hidden < 20 && hidden % 2 === 0, "twenty tiles in ten rows do not fit; the rail shows the top, whatever sel says");
  assert.equal(bySel[0], hidden, "entered at the top: the same rows");
  for (let k = 0; k < hidden / 2; k++) assert.equal(bySel[k + 1], bySel[k] - 2, "each step shows one row, two tiles, more at the foot");
  assert.ok(bySel.slice(hidden / 2).every((n) => n === 0), "at the end, and past it, nothing is hidden");
  assert.equal(+m[3], 0, "rows that fit hide nothing");
});
