import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { device, firmware, platforms, TARGET } from "../../../contract/platforms.ts";

const read = (p: string) => JSON.parse(readFileSync(new URL(`../../../contract/${p}`, import.meta.url), "utf8"));
/** the data keys: "$comment" notes may differ per platform */
const keys = (o: object) => Object.keys(o).filter((k) => !k.startsWith("$")).sort();

test("each platform's contract folder names its own platform and has the same shape as the target's", () => {
  for (const [id, p] of Object.entries(platforms)) {
    assert.equal(p.device.platform, id, `contract/${id}/device.json platform`);
    assert.equal(read(`${id}/device.json`).platform, id);
    assert.equal(p.device.product_device, `e3t_${id}`, `${id}: ro.product.device is e3t_<platform>`);
    assert.deepEqual(keys(p.device), keys(device), `${id}: device.json top-level keys`);
    for (const k of ["paths", "files", "labels", "init", "usb", "keys", "tree"] as const)
      assert.deepEqual(keys(p.device[k]), keys(device[k]), `${id}: device.json ${k}`);
    assert.deepEqual(keys(p.firmware), keys(firmware), `${id}: firmware.json top-level keys`);
    assert.ok(p.firmware.latest in p.firmware.firmware, `${id}: latest has an entry`);
  }
});

test("the target is a platform with a contract", () => {
  assert.equal(device.platform, TARGET);
  assert.ok(TARGET in platforms);
});

test("contract/firmware.json, kept for readers of the old path (the README badge), equals the target's", () => {
  assert.deepEqual(read("firmware.json"), read(`${TARGET}/firmware.json`));
});
