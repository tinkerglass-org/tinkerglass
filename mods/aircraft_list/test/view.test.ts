// The aircraft list's view (view.h): which rows of DJI's table it shows and how rows map back
// to table indices, and that mod.json has one setting per type, in the table's order.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostC } from "../../../host/testing.ts";
import { validateManifest } from "../../../host/core/src/mod/manifest.ts";
import { tmpDir } from "../../../host/leftovers.ts";

const { after, before, test } = hostC;

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = tmpDir("aircraft-list-");
const BIN = join(TMP, "view");
before(() => {
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-o", BIN, resolve(HERE, "driver.c")]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

function run(...cmds: string[][]): string[][] {
  const out = execFileSync(BIN, { input: cmds.map((c) => c.join("\t")).join("\n") + "\n" }).toString();
  return out.split("--\n").slice(0, -1).map((b) => b.split("\n").filter(Boolean));
}

const manifest = validateManifest(JSON.parse(readFileSync(resolve(HERE, "../mod.json"), "utf8")));
/** DJI's table as the stock UI logs it at start (ConfigLUT) on 01.00.1600 */
const LUT = "152,159,182,158,289,124,140,141,120,126";
const types = () => run(["types"])[0].map(Number);
const bit = (type: number) => 1 << types().indexOf(type);
const rows = (selected: number, hide: number, lut = LUT) => run(["rows", lut, String(selected), String(hide)])[0]?.[0] ?? "";
const rowOf = (selected: number, hide: number, idx: number) => Number(run(["rowof", LUT, String(selected), String(hide), String(idx)])[0][0]);

test("mod.json has a show_<type> switch per type, in the table's order, all on by default", () => {
  assert.deepEqual(Object.keys(manifest.config!), types().map((t) => `show_${t}`));
  assert.deepEqual(types().join(","), LUT);
  for (const f of Object.values(manifest.config!)) {
    assert.equal(f.type, "bool");
    assert.equal(f.default, true);
    assert.equal(f.live, true);
  }
});

test("nothing hidden shows the whole table", () => {
  assert.equal(rows(7, 0), "0 1 2 3 4 5 6 7 8 9");
});

test("hidden types drop out, the order stays", () => {
  assert.equal(rows(-1, bit(159) | bit(289) | bit(120)), "0 2 3 5 6 7 9");
});

test("the selected aircraft stays listed when hidden", () => {
  assert.equal(rows(7, bit(141) | bit(140)), "0 1 2 3 4 5 7 8 9");
  assert.equal(rowOf(7, bit(141) | bit(140), 7), 6);
});

test("rows map back to table indices; a hidden index has no row", () => {
  const hide = bit(152) | bit(182);
  assert.equal(rowOf(-1, hide, 1), 0);
  assert.equal(rowOf(-1, hide, 3), 1);
  assert.equal(rowOf(-1, hide, 0), -1);
});

test("everything hidden and nothing selected leaves an empty list", () => {
  assert.equal(rows(-1, (1 << types().length) - 1), "");
});

test("a type the mod doesn't know is always shown", () => {
  assert.equal(rows(-1, (1 << types().length) - 1, "152,999,126"), "1");
});
