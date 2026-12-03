// The osdfont converter (web/convert.ts) and the PNG tools under it (tools/png.ts), on synthetic
// fonts made here: no third-party font is in the repository. The last test checks the converter's
// output with tgf.h itself (the C driver), so the two agree on the format.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hostC } from "../../../host/testing.ts";
import {
  checkPixels, checkTgf, convertFont, detectLayout, previewOver, TARGETS, tgfFileSize,
  TGF_E_FLAGS, TGF_E_GRID, TGF_E_LENGTH, TGF_E_MAGIC, TGF_E_SHORT, TGF_E_SIZE, TGF_OK,
  type Rgba, type Target,
} from "../web/convert.ts";
import { decodePng, encodePng } from "../tools/png.ts";
import { main as png2tgf } from "../tools/png2tgf.ts";

const MOD = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TMP = mkdtempSync(join(tmpdir(), "osdfont-convert-"));
after(() => rmSync(TMP, { recursive: true, force: true }));

type Px = [number, number, number, number];
const SENTINEL: Px = [1, 254, 7, 255]; // must never reach the sheet

/**
 * A column picture: `columns` columns of 256 glyphs of gw x gh. Column 0, glyph c (c < 0xA0) is
 * filled with `fill(c)` plus a 1/3-glyph marker block in its top-left quadrant of colour `mark`;
 * every other column and glyphs >= 0xA0 are the sentinel.
 */
function font(gw: number, gh: number, o: { columns?: number; fill?: (c: number) => Px; mark?: Px } = {}): Rgba {
  const columns = o.columns ?? 4, width = gw * columns, height = gh * 256;
  const data = new Uint8Array(width * height * 4);
  const fill = o.fill ?? ((c: number): Px => [c, 0, 255 - c, 255]);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const code = Math.floor(y / gh), gx = x % gw, gy = y % gh;
      let p: Px = SENTINEL;
      if (x < gw && code < 0xa0) {
        p = fill(code);
        if (o.mark && gx >= gw / 6 && gx < gw / 2 && gy >= gh / 6 && gy < gh / 2) p = o.mark;
      }
      data.set(p, (y * width + x) * 4);
    }
  return { width, height, data };
}

/** BGRA pixel of the sheet at x, y. */
function at(file: Uint8Array, t: Target, x: number, y: number): Px {
  const i = 16 + (y * TARGETS[t].w + x) * 4;
  return [file[i], file[i + 1], file[i + 2], file[i + 3]];
}
const cellXY = (t: Target, code: number, fx: number, fy: number) => {
  const c = TARGETS[t].cell;
  return [(code & 15) * c.w + Math.floor(fx * c.w), (code >> 4) * c.h + Math.floor(fy * c.h)] as const;
};

const header = (f: Uint8Array) => {
  const v = new DataView(f.buffer, f.byteOffset, 16);
  return [String.fromCharCode(...f.subarray(0, 4)), v.getUint16(4, true), v.getUint16(6, true), v.getUint16(8, true), v.getUint16(10, true), v.getUint32(12, true)];
};

test("the layout comes from the picture size: 36x54 or 24x36 glyphs, 256 per column", () => {
  assert.deepEqual(detectLayout(36, 13824), { glyph: { w: 36, h: 54 }, columns: 1 });
  assert.deepEqual(detectLayout(144, 13824), { glyph: { w: 36, h: 54 }, columns: 4 }, "msp-osd font_btfl.png");
  assert.deepEqual(detectLayout(96, 9216), { glyph: { w: 24, h: 36 }, columns: 4 }, "msp-osd font_btfl_hd.png");
  assert.deepEqual(detectLayout(72, 9216), { glyph: { w: 24, h: 36 }, columns: 3 }, "72 wide: the height decides");
});

test("other sizes are refused with the reason", () => {
  assert.throws(() => detectLayout(576, 540), /not a font column picture/, "a .tgf-sized sheet");
  assert.throws(() => detectLayout(36, 54 * 255), /not a font column picture/, "255 glyphs");
  assert.throws(() => detectLayout(40, 13824), /not a multiple of 36/);
  assert.throws(() => detectLayout(12, 9216), /not a multiple of 24/);
  assert.throws(() => detectLayout(0, 0), /not a font column picture/);
  assert.throws(() => convertFont({ width: 36, height: 13824, data: new Uint8Array(10) }, "hd"), /pixel data/);
});

for (const target of ["hd", "auto"] as const)
  test(`the file for ${target}: exact size and header, flag premultiplied`, () => {
    const f = convertFont(font(36, 54, { columns: 1 }), target);
    const t = TARGETS[target];
    assert.equal(f.length, target === "hd" ? 1_244_176 : 1_858_576);
    assert.equal(f.length, tgfFileSize(target));
    assert.deepEqual(header(f), ["TGF1", t.w, t.h, 16, 10, 1]);
    assert.deepEqual(checkTgf(f, target), { code: TGF_OK, flags: 1 });
    assert.deepEqual(checkPixels(f, target), []);
  });

for (const [gw, gh] of [[36, 54], [24, 36]] as const)
  for (const target of ["hd", "auto"] as const)
    test(`${gw}x${gh} -> ${target}: glyph of code c lands in cell c, BGRA, nothing from other columns or codes >= 0xA0`, () => {
      const mark: Px = [255, 255, 255, 255];
      const f = convertFont(font(gw, gh, { mark }), target);
      for (let code = 1; code < 0xa0; code++) {
        // far from the marker: the glyph's fill, as B, G, R, A
        assert.deepEqual(at(f, target, ...cellXY(target, code, 0.8, 0.8)), [255 - code, 0, code, 255], `code 0x${code.toString(16)}`);
        // inside the marker (top left), not mirrored to the top right or bottom left
        assert.deepEqual(at(f, target, ...cellXY(target, code, 0.3, 0.3)), [255, 255, 255, 255]);
        assert.notDeepEqual(at(f, target, ...cellXY(target, code, 0.7, 0.3)), [255, 255, 255, 255]);
        assert.notDeepEqual(at(f, target, ...cellXY(target, code, 0.3, 0.7)), [255, 255, 255, 255]);
      }
      const px = f.subarray(16);
      for (let i = 0; i < px.length; i += 4)
        assert.ok(!(px[i] === SENTINEL[2] && px[i + 1] === SENTINEL[1] && px[i + 2] === SENTINEL[0]), "a sentinel pixel");
    });

test("scaled cells keep their edges: no colour bleeds in from the neighbouring glyph", () => {
  const fill = (c: number): Px => (c % 2 ? [255, 0, 0, 255] : [0, 0, 255, 255]);
  for (const [gw, gh, target] of [[24, 36, "hd"], [36, 54, "auto"], [24, 36, "auto"]] as const) {
    const f = convertFont(font(gw, gh, { fill }), target);
    const c = TARGETS[target].cell;
    for (const code of [0x11, 0x12, 0x5e, 0x9f]) {
      const ox = (code & 15) * c.w, oy = (code >> 4) * c.h, want = code % 2 ? [0, 0, 255, 255] : [255, 0, 0, 255];
      for (const [x, y] of [[0, 0], [c.w - 1, 0], [0, c.h - 1], [c.w - 1, c.h - 1], [c.w >> 1, 0], [0, c.h >> 1]])
        assert.deepEqual(at(f, target, ox + x, oy + y), want, `${gw}x${gh}->${target} code ${code} at ${x},${y}`);
    }
  }
});

test("code 0x00 comes out fully transparent, whatever the font has there", () => {
  for (const [gw, gh] of [[36, 54], [24, 36]] as const)
    for (const target of ["hd", "auto"] as const) {
      const f = convertFont(font(gw, gh, { fill: () => [200, 100, 50, 255] }), target);
      const c = TARGETS[target].cell;
      for (let y = 0; y < c.h; y++) for (let x = 0; x < c.w; x++) assert.deepEqual(at(f, target, x, y), [0, 0, 0, 0]);
      assert.deepEqual(checkPixels(f, target), []);
    }
});

test("premultiplied: 1:1 is tgf.h's (c*a + 127)/255 exactly; every colour <= alpha on every path", () => {
  const fill = (c: number): Px => [(c * 37) & 255, (c * 91) & 255, 255 - c, (c * 53) & 255];
  const f = convertFont(font(36, 54, { fill }), "hd");
  for (let code = 1; code < 0xa0; code++) {
    const [r, g, b, a] = fill(code);
    const pm = (v: number) => Math.floor((v * a + 127) / 255);
    assert.deepEqual(at(f, "hd", ...cellXY("hd", code, 0.5, 0.5)), [pm(b), pm(g), pm(r), a]);
  }
  // half-transparent strokes on a transparent ground, scaled: soft edges, never colour above alpha
  const stroke = font(24, 36, { fill: () => [0, 0, 0, 0], mark: [255, 200, 40, 128] });
  for (const target of ["hd", "auto"] as const) {
    const g = convertFont(stroke, target);
    const px = g.subarray(16);
    let partial = 0;
    for (let i = 0; i < px.length; i += 4) {
      assert.ok(px[i] <= px[i + 3] && px[i + 1] <= px[i + 3] && px[i + 2] <= px[i + 3], `pixel ${i / 4}`);
      if (px[i + 3] === 0) assert.deepEqual([px[i], px[i + 1], px[i + 2]], [0, 0, 0]);
      if (px[i + 3] > 0 && px[i + 3] < 128) partial++;
    }
    // x1.5 puts this stroke's edges on whole pixels; x44/24 does not, so its edge is soft
    if (target === "auto") assert.ok(partial > 0, "the scaled edge is soft");
  }
  // straight-alpha pixels with a colour but alpha 0 must not tint the edges (premultiplied before resampling)
  const dirty = font(24, 36, { fill: () => [0, 255, 0, 0], mark: [255, 0, 0, 255] }); // green, fully transparent ground
  const h = convertFont(dirty, "hd").subarray(16);
  for (let i = 0; i < h.length; i += 4) assert.equal(h[i + 1], 0, "no green from transparent pixels");
});

test("the checks match tgf.h's order and codes", () => {
  const good = convertFont(font(24, 36, { columns: 1 }), "hd");
  const bad = (edit: (f: Uint8Array) => void, f0 = good) => { const f = f0.slice(); edit(f); return checkTgf(f, "hd").code; };
  assert.equal(checkTgf(good.subarray(0, 15), "hd").code, TGF_E_SHORT);
  assert.equal(bad((f) => { f[3] = 0x32; }), TGF_E_MAGIC);
  assert.equal(checkTgf(good, "auto").code, TGF_E_SIZE, "an HD sheet in the Auto slot");
  assert.equal(bad((f) => { f[10] = 15; }), TGF_E_GRID);
  assert.equal(bad((f) => { f[12] = 3; }), TGF_E_FLAGS);
  assert.equal(checkTgf(good.subarray(0, good.length - 1), "hd").code, TGF_E_LENGTH);
});

test("PNG: every filter type and RGB/RGBA round-trip; palette, 16-bit and interlaced are refused", () => {
  const width = 13, height = 10, data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i * 97 + (i >> 3) * 31) & 255;
  const img = { width, height, data };
  const back = decodePng(encodePng(img, 4, (y) => y % 5));
  assert.deepEqual([back.width, back.height], [width, height]);
  assert.deepEqual(Buffer.from(back.data), Buffer.from(data));
  const rgb = decodePng(encodePng(img, 3, (y) => 4 - (y % 5)));
  for (let i = 0; i < data.length; i += 4) assert.deepEqual([...rgb.data.subarray(i, i + 4)], [data[i], data[i + 1], data[i + 2], 255]);
  const png = encodePng(img);
  const ihdr = (edit: (b: Buffer) => void) => { const b = Buffer.from(png); edit(b); return () => decodePng(b); };
  assert.throws(ihdr((b) => { b[24] = 16; }), /bit depth 16/);
  assert.throws(ihdr((b) => { b[25] = 3; }), /colour type 3/);
  assert.throws(ihdr((b) => { b[28] = 1; }), /interlaced/);
  assert.throws(() => decodePng(new Uint8Array(20)), /not a PNG/);
});

test("the preview composites the premultiplied sheet over grey, back in RGBA", () => {
  const f = convertFont(font(36, 54, { columns: 1, fill: () => [255, 0, 0, 255] }), "hd");
  const p = previewOver(f, "hd", 0x30);
  assert.deepEqual([...p.data.subarray(0, 4)], [0x30, 0x30, 0x30, 255], "cell 0x00: the grey");
  const i = (60 * 576 + 40) * 4;
  assert.deepEqual([...p.data.subarray(i, i + 4)], [255, 0, 0, 255], "code 0x11: red");
});

test("the CLI (tools/png2tgf.ts): a column PNG in, the same file as convertFont out; bad usage is exit code 2", () => {
  const img = font(24, 36, { columns: 2 });
  const png = join(TMP, "font.png"), out = join(TMP, "cli.tgf"), preview = join(TMP, "preview.png");
  writeFileSync(png, encodePng(img));
  assert.equal(png2tgf([png, out, "--target=auto", `--preview=${preview}`]), 0);
  assert.deepEqual(Buffer.from(readFileSync(out)), Buffer.from(convertFont(img, "auto")));
  assert.deepEqual([decodePng(readFileSync(preview)).width, decodePng(readFileSync(preview)).height], [704, 660]);
  assert.equal(png2tgf([png]), 2);
  assert.equal(png2tgf([png, out, "--target=sd"]), 2);
  assert.equal(png2tgf([png, out, "--scale=2"]), 2);
});

hostC.test("tgf.h accepts the converter's files (the C driver's check)", () => {
  const bin = join(TMP, "osdfont-driver");
  execFileSync("cc", ["-O2", "-std=gnu11", "-o", bin, join(MOD, "test/driver.c")], { stdio: "inherit" });
  for (const [target, w, h] of [["hd", 576, 540], ["auto", 704, 660]] as const) {
    const p = join(TMP, `${target}.tgf`);
    writeFileSync(p, convertFont(font(24, 36, { columns: 1 }), target));
    const out = execFileSync(bin, { input: `check\t${p}\t${w}\t${h}\n` }).toString();
    assert.equal(out.split("\n")[0], "ok 1");
  }
});
