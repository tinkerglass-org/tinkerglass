// The osdfont mod: the .tgf checks and the pixel preparation (tgf.h, built for this machine by
// driver.c), the agreement of tgf.h's slots with mod.json, and the settings schema.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostC } from "../../../host/testing.ts";
import type { BundleMod } from "../../../host/core/src/bundle.ts";
import { validateManifest } from "../../../host/core/src/manifest.ts";
import { settingsText } from "../../../host/core/src/plan.ts";

const { after, before, test } = hostC;

const HERE = dirname(fileURLToPath(import.meta.url));
const MOD = resolve(HERE, "..");
const TMP = mkdtempSync(join(tmpdir(), "osdfont-"));
after(() => rmSync(TMP, { recursive: true, force: true }));

let run: (...cmds: string[][]) => string[][];
before(() => {
  const bin = join(TMP, "osdfont-driver");
  execFileSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-o", bin, join(MOD, "test/driver.c")], { stdio: "inherit" });
  run = (...cmds) => {
    const out = execFileSync(bin, { input: cmds.map((c) => c.join("\t")).join("\n") + "\n" }).toString();
    return out.split("--\n").slice(0, -1).map((b) => b.split("\n").filter(Boolean));
  };
});

const manifest = validateManifest(JSON.parse(readFileSync(join(MOD, "mod.json"), "utf8")));
const HD = { w: 576, h: 540 }, AUTO = { w: 704, h: 660 };

/** A .tgf written here, independently of tgf.h. */
function tgf(o: { w: number; h: number; magic?: string; cols?: number; rows?: number; flags?: number; extra?: number }): Buffer {
  const hdr = Buffer.alloc(16);
  hdr.write(o.magic ?? "TGF1", 0, "latin1");
  hdr.writeUInt16LE(o.w, 4);
  hdr.writeUInt16LE(o.h, 6);
  hdr.writeUInt16LE(o.cols ?? 16, 8);
  hdr.writeUInt16LE(o.rows ?? 10, 10);
  hdr.writeUInt32LE(o.flags ?? 0, 12);
  const n = o.w * o.h * 4 + (o.extra ?? 0);
  return Buffer.concat([hdr, Buffer.alloc(Math.max(n, 0), 0x40)]);
}
let files = 0;
function check(data: Buffer, w: number, h: number): string {
  const p = join(TMP, `f${files++}.tgf`);
  writeFileSync(p, data);
  return run(["check", p, String(w), String(h)])[0][0];
}

test("tgf.h's slots are mod.json's data slots: Auto 704x660, HD 576x540", () => {
  const slots = run(["slots"])[0].map((l) => l.split("\t"));
  assert.deepEqual(slots, [
    ["MxDisplayPortBFAutoFont", "font_auto.tgf", "704", "660", String(16 + 704 * 660 * 4)],
    ["MxDisplayPortBFHDFont", "font_hd.tgf", "576", "540", String(16 + 576 * 540 * 4)],
  ]);
  assert.deepEqual(Object.keys(manifest.data!).sort(), ["font_auto", "font_hd"]);
  // 16x10 cells: 36x54 (HD), 44x66 (Auto); 160 cells = Betaflight codes 0x00..0x9F
  for (const [, , w, h] of slots) assert.deepEqual([Number(w) % 16, Number(h) % 10, Number(h) / 10 / (Number(w) / 16)], [0, 0, 1.5]);
  for (const [, file, , , bytes] of slots) {
    const slot = Object.values(manifest.data!).find((d) => d.file === file);
    assert.ok(slot, `${file} has a data slot`);
    assert.ok(slot.max_kb * 1024 >= Number(bytes), `${file}: max_kb ${slot.max_kb} holds ${bytes} bytes (the app refuses larger)`);
    assert.ok(slot.max_kb * 1024 < Number(bytes) + 4096, `${file}: max_kb is tight`);
  }
});

test("a valid file passes, with its flags", () => {
  assert.equal(check(tgf(HD), HD.w, HD.h), "ok 0");
  assert.equal(check(tgf({ ...AUTO, flags: 1 }), AUTO.w, AUTO.h), "ok 1");
});

test("every wrong field is refused", () => {
  const err = (s: string) => s.split(" ")[0] === "err";
  assert.match(check(tgf({ ...HD, magic: "TGF2" }), HD.w, HD.h), /^err 2 /, "magic");
  assert.match(check(tgf(HD), AUTO.w, AUTO.h), /^err 3 /, "an HD sheet in the Auto slot");
  assert.match(check(tgf(AUTO), HD.w, HD.h), /^err 3 /, "an Auto sheet in the HD slot");
  assert.match(check(tgf({ ...HD, cols: 15 }), HD.w, HD.h), /^err 4 /, "columns");
  assert.match(check(tgf({ ...HD, rows: 15 }), HD.w, HD.h), /^err 4 /, "rows: 15 was the first guess, 10 is right");
  assert.match(check(tgf({ ...HD, flags: 2 }), HD.w, HD.h), /^err 5 /, "unknown flag");
  assert.match(check(tgf({ ...HD, extra: 1 }), HD.w, HD.h), /^err 6 /, "one byte too many");
  assert.match(check(tgf({ ...HD, extra: -1 }), HD.w, HD.h), /^err 6 /, "one byte short");
  assert.match(check(Buffer.from("TGF1"), HD.w, HD.h), /^err 1 /, "header cut short");
  assert.match(check(Buffer.alloc(0), HD.w, HD.h), /^err 1 /, "empty");
  assert.ok(err(check(tgf({ w: 576 * 2, h: 270 }), HD.w, HD.h)), "same byte count, other shape");
});

const hex = (...px: number[][]) => Buffer.from(px.flat()).toString("hex");

test("premultiply: each colour byte becomes round(c*a/255); opaque and transparent are exact", () => {
  assert.equal(run(["premultiply", hex([255, 128, 1, 255], [255, 128, 2, 0], [255, 128, 0, 128], [200, 100, 50, 51])])[0][0],
    hex([255, 128, 1, 255], [0, 0, 0, 0], [128, 64, 0, 128], [40, 20, 10, 51]));
  for (let a = 0; a < 256; a += 17)
    for (const c of [0, 1, 127, 128, 254, 255]) {
      const out = Buffer.from(run(["premultiply", hex([c, c, c, a])])[0][0], "hex");
      assert.equal(out[0], Math.round((c * a) / 255), `c=${c} a=${a}`);
      assert.equal(out[3], a, "alpha stays");
    }
});

test("unpremultiply undoes premultiply up to rounding, never above 255", () => {
  assert.equal(run(["unpremultiply", hex([128, 64, 0, 128], [9, 9, 9, 0], [200, 10, 10, 100])])[0][0],
    hex([255, 128, 0, 128], [0, 0, 0, 0], [255, 26, 26, 100]));
});

test("prepare: EW wants premultiplied pixels; a straight-alpha file is premultiplied on load", () => {
  const ew = run(["ewpremultiplied"])[0][0];
  assert.equal(ew, "1", "EW's blend on 01.00.1600 is premultiplied");
  const straight = hex([200, 100, 50, 51]), pm = hex([40, 20, 10, 51]);
  if (ew === "1") {
    assert.equal(run(["prepare", "0", straight])[0][0], pm, "straight alpha is premultiplied");
    assert.equal(run(["prepare", "1", pm])[0][0], pm, "premultiplied stays");
  } else {
    assert.equal(run(["prepare", "1", pm])[0][0], hex([200, 100, 50, 51]), "premultiplied is undone");
    assert.equal(run(["prepare", "0", straight])[0][0], straight, "straight stays");
  }
});

test("blit copies rows into a padded lock and refuses a lock it does not understand", () => {
  assert.equal(run(["blit", "576", "540", "4", String(576 * 4 + 8)])[0][0], "ok", "the measured pitch: w*4 + 8");
  assert.equal(run(["blit", "704", "660", "4", String(704 * 4)])[0][0], "ok", "no padding");
  assert.equal(run(["blit", "576", "540", "3", String(576 * 4)])[0][0], "refused", "3 bytes per pixel");
  assert.equal(run(["blit", "576", "540", "4", String(576 * 4 - 4)])[0][0], "refused", "rows too short");
  assert.equal(run(["blit", "576", "540", "4", String(576 * 8 + 4)])[0][0], "refused", "a garbage pitch");
});

test("the setting: one bool, on by default, not live (a change restarts the UI, which reloads the fonts)", () => {
  assert.deepEqual(Object.keys(manifest.config!), ["enabled"]);
  const f = manifest.config!.enabled;
  assert.equal(f.type, "bool");
  assert.equal(f.default, true);
  assert.ok(!f.live);
  assert.equal(settingsText([{ manifest, files: [] } as BundleMod]), [
    "tinkerglass-settings\t1",
    "mod\tosdfont\tBetaflight OSD font",
    "bool\tosdfont\tenabled\t1\tUse my OSD font",
  ].join("\n") + "\n");
});

test("experimental, not preselected, built from osdfont.c alone", () => {
  assert.equal(manifest.experimental, true);
  assert.equal(manifest.default, false);
  assert.deepEqual(manifest.build!.preload!.src, ["osdfont.c"]);
});
