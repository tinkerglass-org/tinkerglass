import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFlatSpace, type SpaceFile } from "../src/flatspace.ts";

const BLOCK = 4096, INDEX = "flat.index";
/** A file of that many 4 KB blocks. */
const file = (dest: string, blocks: number, kind: "vendor" | "data" = "vendor"): SpaceFile =>
  ({ dest, data: new Uint8Array(blocks * BLOCK), kind });
const disk = (mount: string, freeBlocks: number) =>
  ({ mount, device: "test", totalKb: 1000, usedKb: 1000 - freeBlocks * 4, freeKb: freeBlocks * 4 });
const quiet = () => {};
/** The check with this much free (in blocks); no log margin, to see the files alone. */
const check = (files: SpaceFile[], old: SpaceFile[], vendor: number, data: number, same: string[] = [], logBytes = 0, previousSame?: string[]) =>
  checkFlatSpace(files, old, INDEX, [disk("/vendor", vendor), disk("/data", data)], logBytes, quiet, new Set(same),
    previousSame ? new Set(previousSame) : undefined);

test("a first install reserves vendor files, one staging copy, index and log space", () => {
  const files = [file("a", 1), file("b", 2), file("d", 1, "data"), file(INDEX, 1, "data")];
  check(files, [], 3, 4, [], BLOCK);
  assert.throws(() => check(files, [], 2, 4, [], BLOCK), /vendor.*12 KB/);
  assert.throws(() => check(files, [], 3, 3, [], BLOCK), /data.*16 KB/);
});

test("updates skip identical programs but need room for the old and new copies during replacement", () => {
  const same = file("same", 8);
  const old = [same, file("a", 2), file("removed", 4)], files = [same, file("a", 3), file("b", 2)];
  check(files, old, 5, 4, ["same"]);
  // forward: 3 for a's copy, then 1 of growth + 2 for b; back: 3 of growth + 2 for the old a
  assert.throws(() => check(files, old, 4, 4, ["same"]), /vendor.*20 KB/);
  assert.throws(() => check([same], old, 0, 8), /vendor/);
});

test("a data file of the same size still needs room for its second copy", () => {
  const files = [file("d", 3, "data")], old = [file("d", 3, "data")];
  check(files, old, 0, 3);
  assert.throws(() => check(files, old, 0, 2), /data.*12 KB/);
});

test("the way back needs the old files' copies on top of everything the update added", () => {
  const files = [file("a", 1), file("new", 2)], old = [file("a", 6)];
  check(files, old, 8, 8);
  assert.throws(() => check(files, old, 7, 8), /vendor.*32 KB/);
  assert.throws(() => check(files, old, 8, 7), /data.*32 KB/);
  // a data file of a dropped mod is written again too, a /vendor one is still there
  check([], [file("gone", 5)], 0, 0);
  assert.throws(() => check([], [file("gone", 5, "data")], 0, 4), /data.*20 KB/);
});

test("missing mounts warn without borrowing capacity from a child mount", () => {
  const warnings: string[] = [];
  checkFlatSpace([file("x", 1)], [], INDEX, [{ ...disk("/data/media", 0) }], 1024, (s) => warnings.push(s), new Set());
  assert.equal(warnings.length, 2);
  assert.match(warnings.join(" "), /vendor.*data/);
});

test("replacing flat.index credits the old index removed before writes", () => {
  const files = [file("d", 2, "data"), file(INDEX, 2, "data")], old = [file("d", 2, "data"), file(INDEX, 2, "data")];
  // A stranded flat.index.new may coexist with a restored data file.
  check(files, old, 0, 2);
  assert.throws(() => check(files, old, 0, 1), /data.*8 KB/);
  assert.throws(() => check(files, [], 0, 3), /data.*16 KB/);
});

test("small files count as whole blocks", () => {
  const files = Array.from({ length: 5 }, (_, i): SpaceFile => ({ dest: `f${i}`, data: new Uint8Array(1), kind: "vendor" }));
  check(files, [], 5, 1);
  assert.throws(() => check(files, [], 4, 1), /vendor.*20 KB/);
});

test("an interrupted second replacement can leave its copy beside the first rollback", () => {
  for (const kind of ["vendor", "data"] as const) {
    const files = [file("a", 3, kind), file("b", 5, kind)];
    check(files, files, 8, 8);
    assert.throws(() => check(files, files, 7, 7), kind === "vendor" ? /vendor.*32 KB/ : /data.*32 KB/);
  }
});

test("rollback budgets a previous vendor file whose live mode differs, even when the plan drops it", () => {
  const files = [file("a", 3)], old = [file("a", 3), file("dropped", 5)];
  // The dropped file matches its indexed mode: rollback leaves it alone.
  check(files, old, 3, 5, [], 0, ["a", "dropped"]);
  // Its live mode differs, so rollback must copy the 5-block file back beside the forward copy.
  assert.throws(() => check(files, old, 7, 8, [], 0, ["a"]), /vendor.*32 KB/);
  assert.throws(() => check(files, old, 8, 7, [], 0, ["a"]), /data.*32 KB/);
  check(files, old, 8, 8, [], 0, ["a"]);
});
