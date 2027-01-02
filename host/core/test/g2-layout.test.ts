// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRuntimeLayout } from "../src/bundle.ts";
import { dataLayout, device, firmwareInfo, firmware } from "../src/contract.ts";
import { genHeader } from "../../cli/src/gen.ts";

const g2 = firmware.g2.platform;
const bytes = (s: string) => new TextEncoder().encode(s);
const runtime = () => new Map([
  [device.files.tgd, bytes("tgd\0" + device.paths.data_current + "\0")],
  [device.files.loader, bytes("loader")],
]);

test("G2 host, supervisor, hub and touch input share the data-only contract", () => {
  const h = genHeader(g2);
  assert.equal(firmwareInfo(null, g2).installLayout, "data");
  assert.equal(dataLayout(g2), true);
  for (const line of [
    "#define TG_LAYOUT_DATA 1",
    `#define TG_PATH_VENDOR_ROOT "${device.paths.data_root}"`,
    `#define TG_PATH_CURRENT "${device.paths.data_current}"`,
    `#define TG_PATH_HUB_PROGRAM "${device.paths.data_current}/${device.files.hub}"`,
    `#define TG_G2_KEY_BUTTON_CODE ${device.keys_g2.button.code}`,
    `#define TG_G2_KEY_TOUCH_NAME "${device.keys_g2.touch.name}"`,
    `#define TG_G2_KEY_TOUCH_MAX ${device.keys_g2.touch.max}`,
  ]) assert.ok(h.split("\n").includes(line), line);
  for (const platform of ["zv902", "zv300"]) {
    assert.equal(dataLayout(platform), false);
    assert.doesNotMatch(genHeader(platform), /^#define TG_(LAYOUT_DATA|G2_KEY_)/m);
  }
});

test("G2 packaging rejects vendor boot, USB and mismatched supervisors", () => {
  checkRuntimeLayout(g2, runtime());
  for (const name of [device.files.usbd, device.files.boot_rc]) {
    const files = runtime();
    files.set(name, bytes("unexpected"));
    assert.throws(() => checkRuntimeLayout(g2, files), /unexpected/);
    checkRuntimeLayout("zv902", files);
    checkRuntimeLayout("zv300", files);
  }
  for (const path of [device.paths.current, device.paths.data_current+"-old",
                      device.paths.data_current+"\0"+device.paths.current]) {
    const files = runtime();
    files.set(device.files.tgd, bytes(path + "\0"));
    assert.throws(() => checkRuntimeLayout(g2, files), /supervisor/);
  }
  for (const name of [device.files.tgd, device.files.loader]) {
    const files = runtime();
    files.delete(name);
    assert.throws(() => checkRuntimeLayout(g2, files), /incomplete/);
  }
});
