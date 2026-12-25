import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFlatSpace } from "../src/flatspace.ts";

const file = (dest: string, bytes: number, kind: "vendor" | "data" = "vendor", sha256 = "new") =>
  ({ dest, data: new Uint8Array(bytes), kind, sha256, mode: "0755" });
const disk = (mount: string, freeKb: number) =>
  ({ mount, device: "test", totalKb: 100, usedKb: 100 - freeKb, freeKb });
const quiet = () => {};

test("a first install reserves vendor files, one staging copy, index and log space", () => {
  const files = [file("a", 1024), file("b", 2048), file("flat.index", 1, "data")];
  const check = (v: number, d: number) => checkFlatSpace(files, [], [disk("/vendor", v), disk("/data", d)], 1024, quiet, new Set());
  check(3, 4);
  assert.throws(() => check(2, 4), /vendor.*3 KB/);
  assert.throws(() => check(3, 3), /data.*4 KB/);
});

test("updates skip identical programs but need room for the old and new copies during replacement", () => {
  const same = file("same", 8192);
  const old = [same, file("a", 2048, "vendor", "old"), file("removed", 4096)];
  const files = [same, file("a", 3072), file("b", 2048)];
  const check = (v: number) => checkFlatSpace(files, old, [disk("/vendor", v), disk("/data", 4)], 1024, quiet, new Set(["same"]));
  check(3);
  assert.throws(() => check(2), /vendor.*3 KB/);
  assert.throws(() => checkFlatSpace([same], old, [disk("/vendor", 0)], 0, quiet, new Set()), /vendor/);
});

test("missing mounts warn without borrowing capacity from a child mount", () => {
  const warnings: string[] = [];
  checkFlatSpace([file("x", 1)], [], [disk("/data/media", 0)], 1024, (s) => warnings.push(s), new Set());
  assert.equal(warnings.length, 2);
  assert.match(warnings.join(" "), /vendor.*data/);
});

test("replacing flat.index credits the old index removed before writes", () => {
  const files = [file("flat.index", 2048, "data")];
  const old = [file("flat.index", 2048, "data", "old")];
  checkFlatSpace(files, old, [disk("/data", 1)], 1024, quiet, new Set());
  assert.throws(() => checkFlatSpace(files, [], [disk("/data", 1)], 1024, quiet, new Set()), /data.*3 KB/);
});
