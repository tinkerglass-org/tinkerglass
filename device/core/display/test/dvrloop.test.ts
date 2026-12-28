// core.display's low-wear loop DVR cleanup (dvrloop.h): natural DJI_* ordering independent of
// mtime, lazy single-video deletion until free space meets the reserve, sidecar cleanup, and guards
// against symlinks, non-DJI files, recent writes, read-only cards, and deleting the newest video.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";

const { after, before, test } = hostC;

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = tmpDir("dvrloop-");
const BIN = join(TMP, "dvrloop");

const KB = 1024;
const MB = 1024 * KB;
const NOW = 1_700_000_000;

function makeCard(name: string) {
  const root = join(TMP, name);
  const dcim = join(root, "DCIM");
  mkdirSync(dcim, { recursive: true });
  return { root, dcim };
}

function putFile(path: string, bytes: number, mtime = NOW - 600) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes, 0x41));
  utimesSync(path, mtime, mtime);
}

function run(args: string[]): string {
  return execFileSync(BIN, args).toString().trim();
}

function runLoop(
  root: string,
  dcim: string,
  opts: { total?: number; free?: number; reserve?: number; minAge?: number; maxDel?: number; mount?: number; mode?: "rw" | "ro"; now?: number } = {},
) {
  const out = run([
    "run",
    root,
    dcim,
    String(opts.total ?? 16 * MB),
    String(opts.free ?? 700 * KB),
    String(opts.reserve ?? 1 * MB),
    String(opts.minAge ?? 30),
    String(opts.maxDel ?? 4),
    String(opts.mount ?? 0),
    opts.mode ?? "rw",
    String(opts.now ?? NOW),
  ]);
  return Object.fromEntries(out.split(" ").map((kv) => {
    const [k, v] = kv.split("=");
    return [k, v];
  }));
}

before(() => {
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-o", BIN, resolve(HERE, "dvrloop_driver.c")]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

test("plenty of free space: does nothing and never scans twice", () => {
  const { root, dcim } = makeCard("enough");
  putFile(join(dcim, "DJI_001/DJI_0001.MOV"), 500 * KB);
  putFile(join(dcim, "DJI_001/DJI_0002.MOV"), 500 * KB);
  const r = runLoop(root, dcim, { free: 2 * MB, reserve: 1 * MB });
  assert.equal(r.result, "enough-space");
  assert.equal(r.videos, "0");
  assert.equal(r.calls, "1");
  assert.equal(existsSync(join(dcim, "DJI_001/DJI_0001.MOV")), true);
});

test("lazy single-file deletion removes only oldest video and its matching sidecars", () => {
  const { root, dcim } = makeCard("lazy");
  const d1 = join(dcim, "DJI_001");
  putFile(join(d1, "DJI_0001.MOV"), 600 * KB);
  putFile(join(d1, "DJI_0001.SRT"), 16 * KB);
  putFile(join(d1, "DJI_0001.LRF"), 64 * KB);
  putFile(join(d1, "DJI_0001.thm"), 8 * KB);
  putFile(join(d1, "DJI_0002.MOV"), 600 * KB);
  putFile(join(d1, "DJI_0002.SRT"), 16 * KB);
  putFile(join(d1, "DJI_0003.MOV"), 600 * KB);
  const r = runLoop(root, dcim, { free: 700 * KB, reserve: 1 * MB });
  assert.equal(r.result, "deleted");
  assert.equal(r.videos, "1");
  assert.equal(r.sidecars, "3");
  assert.equal(r.freed, String(688 * KB));
  assert.equal(Number(r.after) >= 1 * MB, true);
  assert.equal(existsSync(join(d1, "DJI_0001.MOV")), false);
  assert.equal(existsSync(join(d1, "DJI_0001.SRT")), false);
  assert.equal(existsSync(join(d1, "DJI_0001.LRF")), false);
  assert.equal(existsSync(join(d1, "DJI_0001.thm")), false);
  assert.equal(existsSync(join(d1, "DJI_0002.MOV")), true);
  assert.equal(existsSync(join(d1, "DJI_0002.SRT")), true);
  assert.equal(existsSync(join(d1, "DJI_0003.MOV")), true);
});

test("natural folder/file order beats backwards mtime (RTC jump-back)", () => {
  const { root, dcim } = makeCard("order");
  putFile(join(dcim, "DJI_001/DJI_0009.MOV"), 400 * KB, NOW - 100);
  putFile(join(dcim, "DJI_001/DJI_0010.MP4"), 400 * KB, NOW - 200);
  putFile(join(dcim, "DJI_002/DJI_0001.mov"), 400 * KB, NOW - 5000);
  const r = runLoop(root, dcim, { free: 700 * KB, reserve: 1 * MB });
  assert.equal(r.result, "deleted");
  assert.equal(r.videos, "1");
  assert.equal(existsSync(join(dcim, "DJI_001/DJI_0009.MOV")), false);
  assert.equal(existsSync(join(dcim, "DJI_001/DJI_0010.MP4")), true);
  assert.equal(existsSync(join(dcim, "DJI_002/DJI_0001.mov")), true);
  assert.equal(run(["natcmp", "DJI_9", "DJI_10"]), "-1");
  assert.equal(run(["natcmp", "dji_0002.MOV", "DJI_0001.mov"]), "1");
});

test("never deletes the newest or only remaining video", () => {
  const { root, dcim } = makeCard("only-one");
  putFile(join(dcim, "DJI_001/DJI_0001.MOV"), 600 * KB);
  const r = runLoop(root, dcim, { free: 100 * KB, reserve: 1 * MB });
  assert.equal(r.result, "no-candidate");
  assert.equal(r.videos, "0");
  assert.equal(existsSync(join(dcim, "DJI_001/DJI_0001.MOV")), true);
});

test("recent-write guard skips clips younger than min_age_s", () => {
  const { root, dcim } = makeCard("recent");
  putFile(join(dcim, "DJI_001/DJI_0001.MOV"), 600 * KB, NOW - 5);
  putFile(join(dcim, "DJI_001/DJI_0002.MOV"), 600 * KB, NOW - 1);
  const r1 = runLoop(root, dcim, { free: 500 * KB, reserve: 1 * MB, minAge: 30, now: NOW });
  assert.equal(r1.result, "no-candidate");
  assert.equal(r1.videos, "0");
  const r2 = runLoop(root, dcim, { free: 500 * KB, reserve: 1 * MB, minAge: 30, now: NOW + 40 });
  assert.equal(r2.result, "deleted");
  assert.equal(r2.videos, "1");
  assert.equal(existsSync(join(dcim, "DJI_001/DJI_0001.MOV")), false);
  assert.equal(existsSync(join(dcim, "DJI_001/DJI_0002.MOV")), true);
});

test("non-DJI files, deeper subdirectories, and symlinks are never touched", () => {
  const { root, dcim } = makeCard("safety");
  const target = join(root, "keep.bin");
  putFile(target, 600 * KB);
  putFile(join(root, "ham_cfg_support"), 100);
  putFile(join(dcim, "custom.MOV"), 600 * KB);
  putFile(join(dcim, "photo.JPG"), 100 * KB);
  putFile(join(dcim, "DJI_001/notes.txt"), 100);
  putFile(join(dcim, "DJI_001/deep/DJI_0000.MOV"), 600 * KB);
  symlinkSync(target, join(dcim, "DJI_001/DJI_0000.MOV"));
  putFile(join(dcim, "DJI_001/DJI_0001.MOV"), 500 * KB);
  putFile(join(dcim, "DJI_001/DJI_0002.MOV"), 500 * KB);
  putFile(join(dcim, "DJI_001/other.SRT"), 10 * KB);
  const r = runLoop(root, dcim, { free: 600 * KB, reserve: 1 * MB });
  assert.equal(r.result, "deleted");
  assert.equal(r.videos, "1");
  assert.equal(r.sidecars, "0");
  assert.equal(existsSync(target), true);
  assert.equal(existsSync(join(dcim, "DJI_001/DJI_0000.MOV")), true);
  assert.equal(existsSync(join(dcim, "DJI_001/DJI_0001.MOV")), false);
  assert.equal(existsSync(join(dcim, "DJI_001/DJI_0002.MOV")), true);
  assert.equal(existsSync(join(dcim, "DJI_001/deep/DJI_0000.MOV")), true);
  assert.equal(existsSync(join(dcim, "custom.MOV")), true);
  assert.equal(existsSync(join(dcim, "photo.JPG")), true);
  assert.equal(existsSync(join(dcim, "DJI_001/other.SRT")), true);
  assert.equal(existsSync(join(root, "ham_cfg_support")), true);
});

test("max_delete caps deletions per pass", () => {
  const { root, dcim } = makeCard("cap");
  for (let i = 1; i <= 6; i++) putFile(join(dcim, `DJI_001/DJI_000${i}.MOV`), 100 * KB);
  const r = runLoop(root, dcim, { free: 100 * KB, reserve: 1 * MB, maxDel: 2 });
  assert.equal(r.result, "deleted");
  assert.equal(r.videos, "2");
  assert.equal(existsSync(join(dcim, "DJI_001/DJI_0001.MOV")), false);
  assert.equal(existsSync(join(dcim, "DJI_001/DJI_0002.MOV")), false);
  assert.equal(existsSync(join(dcim, "DJI_001/DJI_0003.MOV")), true);
});

test("read-only FS, oversized reserve, and unmounted root are skipped safely", () => {
  const { root, dcim } = makeCard("guards");
  putFile(join(dcim, "DJI_001/DJI_0001.MOV"), 500 * KB);
  putFile(join(dcim, "DJI_001/DJI_0002.MOV"), 500 * KB);
  assert.equal(runLoop(root, dcim, { mode: "ro", free: 100 * KB }).result, "read-only");
  assert.equal(runLoop(root, dcim, { total: 1 * MB, reserve: 1 * MB, free: 100 * KB }).result, "reserve-too-large");
  assert.equal(runLoop(root, dcim, { mount: 1, free: 100 * KB }).result, "unmounted");
  assert.equal(existsSync(join(dcim, "DJI_001/DJI_0001.MOV")), true);
});

test("scheduler policy and config parsers behave as expected", () => {
  // enabled, rec_known, rec_active, was_rec_active, cfg_changed, elapsed, poll, fallback, free_dropped
  assert.equal(run(["sched", "0", "1", "1", "0", "1", "99999", "10000", "30000", "1"]), "0");
  assert.equal(run(["sched", "1", "1", "0", "0", "0", "99999", "10000", "30000", "1"]), "0");
  assert.equal(run(["sched", "1", "1", "1", "0", "0", "0", "10000", "30000", "0"]), "1");
  assert.equal(run(["sched", "1", "1", "0", "1", "0", "0", "10000", "30000", "0"]), "1");
  assert.equal(run(["sched", "1", "1", "1", "1", "0", "5000", "10000", "30000", "0"]), "0");
  assert.equal(run(["sched", "1", "1", "1", "1", "0", "10000", "10000", "30000", "0"]), "1");
  assert.equal(run(["sched", "1", "0", "0", "0", "0", "30000", "10000", "30000", "0"]), "0");
  assert.equal(run(["sched", "1", "0", "0", "0", "0", "30000", "10000", "30000", "1"]), "1");
  assert.equal(run(["sched", "1", "0", "0", "0", "1", "0", "10000", "30000", "0"]), "1");
  assert.equal(run(["parse", "bool", "1"]), "1");
  assert.equal(run(["parse", "bool", "true"]), "1");
  assert.equal(run(["parse", "bool", "0"]), "0");
  assert.equal(run(["parse", "gb", "0"]), "1");
  assert.equal(run(["parse", "gb", "4"]), "4");
  assert.equal(run(["parse", "gb", "99"]), "16");
  assert.equal(run(["parse", "gb", "bad"]), "1");
});
