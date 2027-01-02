// The generated platform contract header: G3/N3 stay as before, zv900 gets the data layout,
// its paths, firmware labels and Goggles 2 input keys without a security policy.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { device } from "../../core/src/contract.ts";
import { genHeader, HEADER_PATH } from "../src/gen.ts";

const root = join(import.meta.dirname, "../../..");

test("the committed default (Goggles 3) contract header is current", () => {
  assert.equal(readFileSync(join(root, HEADER_PATH), "utf8"), genHeader(device.platform));
});

test("Goggles 3 and N3 headers do not carry the Goggles 2 data layout or G2 macros", () => {
  for (const platform of ["zv902", "zv300"]) {
    const h = genHeader(platform);
    assert.doesNotMatch(h, /^#define TG_LAYOUT_DATA 1$/m, platform);
    assert.doesNotMatch(h, /^#define TG_G2_/m, platform);
  }
  const g3 = genHeader("zv902");
  assert.match(g3, /^#define TG_PATH_CURRENT "\/vendor\/tinkerglass\/current"$/m);
  assert.match(g3, /^#define TG_PATH_VENDOR_ROOT "\/vendor\/tinkerglass"$/m);
  assert.match(g3, /^#define TG_PATH_DATA_CURRENT "\/data\/tinkerglass\/current"$/m);
  assert.match(g3, /^#define TG_INIT_AUDIO_SERVICE_PROPERTY "dji\.audio_service"$/m);
  const n3 = genHeader("zv300");
  assert.match(n3, /^#define TG_POLICY_FILE /m);
  assert.doesNotMatch(n3, /^#define TG_FLAT 1$/m);
  assert.match(n3, /^#define TG_PATH_CURRENT "\/vendor\/tinkerglass\/current"$/m);
  assert.match(n3, /^#define TG_PATH_VENDOR_ROOT "\/vendor\/tinkerglass"$/m);
});

test("the zv900 header selects the data layout, data paths, firmware labels and keys without policy macros", () => {
  const h = genHeader("zv900");
  assert.match(h, /^#define TG_PLATFORM "zv900"$/m);
  assert.match(h, /^#define TG_LAYOUT_DATA 1$/m);
  assert.doesNotMatch(h, /^#define TG_FLAT 1$/m);
  assert.match(h, /^#define TG_PATH_CURRENT "\/data\/tinkerglass\/current"$/m);
  assert.match(h, /^#define TG_PATH_VENDOR_ROOT "\/data\/tinkerglass"$/m);
  assert.match(h, /^#define TG_PATH_DATA_ROOT "\/data\/tinkerglass"$/m);
  assert.match(h, /^#define TG_PATH_DATA_CURRENT "\/data\/tinkerglass\/current"$/m);
  assert.match(h, /^#define TG_PATH_BOOT_MUSIC_MARKER "\/tmp\/boot_music_play_done"$/m);
  assert.match(h, /^#define TG_PATH_MUTE_SOUND "\/cache\/mute_sound"$/m);
  assert.match(h, /^#define TG_PATH_GFLY_DIR "\/blackbox\/gls_flyctrl"$/m);
  assert.match(h, /^#define TG_PATH_FG_PM_CONTROL "\/sys\/bus\/platform\/devices\/f2600000\.fg_pm\/power\/control"$/m);

  assert.match(h, /^#define TG_FIRMWARE_BUILDS_COUNT 4$/m);
  assert.match(h, /^#define TG_FIRMWARE_BUILDS \{ "10\.00\.81\.84", "1\.12\.0", "10\.00\.81\.98", "1\.15\.0" \}$/m);
  assert.match(h, /^#define TG_SELINUX_STATE_COUNT 0$/m);
  assert.doesNotMatch(h, /^#define TG_(?:G2_SELINUX_|POLICY_)/m);
  assert.match(h, /^#define TG_G2_KEY_BUTTON_DEV "event0"$/m);
  assert.match(h, /^#define TG_G2_KEY_BUTTON_TYPE 1$/m);
  assert.match(h, /^#define TG_G2_KEY_BUTTON_CODE 202$/m);
  assert.match(h, /^#define TG_G2_KEY_TOUCH_DEV "event4"$/m);
  assert.match(h, /^#define TG_G2_KEY_TOUCH_TYPE 3$/m);
  assert.match(h, /^#define TG_G2_KEY_TOUCH_MAX 1319$/m);
  assert.match(h, /^#define TG_G2_KEY_TOUCH_TAP_PX 40$/m);
  assert.match(h, /^#define TG_G2_KEY_TOUCH_SWIPE_PX 120$/m);
  assert.match(h, /^#define TG_G2_KEY_TOUCH_TAP_MS 1200$/m);
  assert.match(h, /^#define TG_G2_KEY_TOUCH_SWIPE_MS 2000$/m);
});

test("PC Display uses the platform frame layout without the Analog contract", { skip: process.platform === "win32" }, async (t) => {
  const mod = process.env.TG_PCDISPLAY_DIR ?? join(root, "mods/pcdisplay");
  if (!process.env.TG_PCDISPLAY_DIR && !existsSync(mod)) return t.skip("optional PC Display checkout absent");
  const { execFileSync } = await import("node:child_process");
  for (const platform of ["zv900", "zv902", "zv300"] as const) {
    const macros = execFileSync("cc", ["-E", "-dM", "-x", "c", "-I", mod, "-I", join(mod, "bridge/gen"), "-Idevice/lib/nanopb", "-"], {
      cwd: root, encoding: "utf8", input: genHeader(platform) + '\n#include "bridge/hwdec.c"\n',
    });
    const names = ["LUMA_H", "UV_STRIDE", "UV_OFF", "UV_H", "PLANES"];
    const actual = names.map(n => macros.match(new RegExp("^#define FRM_" + n + " (0x[0-9a-f]+)", "m"))?.[1]);
    assert.deepEqual(actual, platform === "zv900"
      ? ["0x48", "0x50", "0x54", "0x58", "0x80"]
      : ["0x4c", "0x5c", "0x60", "0x68", "0xb0"]);
  }
});
