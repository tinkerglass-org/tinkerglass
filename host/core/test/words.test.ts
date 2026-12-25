// How hosts name the device: the Goggles' wording stays as it was, the O4 Air Unit (headless) is "the unit".
import assert from "node:assert/strict";
import { test } from "node:test";
import { firmwareInfo } from "../src/contract.ts";
import { deviceWords, healthWaitText, powerText, uninstalledText } from "../src/words.ts";

const GOGGLES = [undefined, null, firmwareInfo("01.00.1600", "zv902"), firmwareInfo("01.00.0900", "zv300")];

test("the Goggles 3, the N3 and an unknown platform keep the goggles' words", () => {
  for (const fw of GOGGLES) {
    assert.deepEqual(deviceWords(fw), { the: "the goggles", are: "are", were: "were", them: "them" });
    assert.equal(powerText(fw, false), "the goggles are rebooting");
    assert.equal(powerText(fw, true), "the goggles are switching off");
  }
});

test("the O4 Air Unit is the unit, with verbs that agree", () => {
  const o4 = firmwareInfo("01.00.0400", "za530");
  assert.equal(o4.headless, true);
  assert.deepEqual(deviceWords(o4), { the: "the unit", are: "is", were: "was", them: "it" });
  assert.equal(powerText(o4, false), "the unit is rebooting");
  assert.equal(powerText(o4, true), "the unit is switching off");
});

test("the health wait and the uninstall's last line: the Goggles' text pinned, the O4's without a UI", () => {
  for (const fw of GOGGLES) {
    assert.equal(healthWaitText(fw, 35), "waiting for the health check (35 s after the UI started)…");
    assert.equal(uninstalledText(fw, "removed with config and data"), "removed with config and data; the stock UI is running");
  }
  const o4 = firmwareInfo("01.00.0400", "za530");
  assert.equal(healthWaitText(o4, 35), "waiting for the health check (35 s after the session started)…");
  assert.equal(uninstalledText(o4, "removed with config and data"), "removed with config and data");
});
