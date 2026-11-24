// The background mod: the generated presets (gen.c, jpeg.c), the choice from its settings
// (choice.h) and its settings schema. The JPEGs are checked with an independent decoder
// (jpeg.ts) against the pictures before encoding.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { BundleMod } from "../../../host/core/src/bundle.ts";
import { validateManifest } from "../../../host/core/src/manifest.ts";
import { settingsText } from "../../../host/core/src/plan.ts";
import { buildDriver } from "./driver.ts";
import { decodeJpeg, type Jpeg } from "./jpeg.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), "background-"));
let run: ReturnType<typeof buildDriver>;
before(() => { run = buildDriver(TMP); });
after(() => rmSync(TMP, { recursive: true, force: true }));

const manifest = validateManifest(JSON.parse(readFileSync(resolve(HERE, "../mod.json"), "utf8")));
const W = 1920, H = 1080;

// sha256 of each preset's JPEG; a change here changes what the goggles show, so bump
// BG_GEN_VERSION in gen.h with it (the goggles redraw their cached file then)
const GOLDEN: Record<string, string> = {
  tinkerglass: "01828351f2601d3ce838cf818306517f692ac293eb7664fd4837d146b42e0e17",
  Dusk: "790777f5bd6e8efdfe7e11b6c78ece69d2dd798da792bf769f63ed83810f99f2",
  Aurora: "b05a947f109a07c58f3a7eaf7cc4aa7da1c5faa21a9a413bb7dc78d8396eb535",
  Stars: "4422563650ccff84cb016a8673ef513b975d6d6b03b6561585d29ee2ae3b1cb7",
  Contours: "dc12a852633639aedce636bdf86eea6b55b88ab0205058d28d36749bab854ac7",
  Graphite: "8bb61a5edc847e66387be9433c752a157c46cd455f22a727f5168240312dacd3",
};
const GEN_VERSION = 2;   // gen.h, for the golden values above

const presets = () => run(["presets"])[0].map((l) => l.split("\t") as [string, string]);
const rendered = new Map<string, { jpeg: Buffer; raw: Buffer; ms: number; decoded: Jpeg }>();
function render(name: string) {
  if (!rendered.has(name)) {
    const j = join(TMP, `${name}.jpg`), r = join(TMP, `${name}.rgb`);
    const [[w], [raw]] = run(["write", name, j], ["rgb", name, r]);
    assert.match(w, /^ok \d+ \d+$/, `${name}: ${w}`);
    assert.match(raw, /^ok /);
    const jpeg = readFileSync(j);
    rendered.set(name, { jpeg, raw: readFileSync(r), ms: Number(w.split(" ")[2]), decoded: decodeJpeg(jpeg) });
  }
  return rendered.get(name)!;
}
const luma = (a: Uint8Array, i: number) => 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2];
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("the presets are mod.json's choices, tinkerglass first and the default; mine and DJI's last", () => {
  const f = manifest.config!.picture;
  assert.deepEqual(f.options, [...presets().map(([n]) => n), "My picture", "DJI picture"]);
  assert.equal(f.default, "tinkerglass");
  assert.equal(presets()[0][0], "tinkerglass");
  assert.ok(f.live, "the mod shows a new choice at once (the bitmap's Reload on the UI thread): no reload");
  assert.deepEqual(Object.keys(manifest.config!), ["picture"], "DJI's screensaver stays as it is");
});

test("the settings app gets the picture choice", () => {
  assert.equal(settingsText([{ manifest, files: [] } as BundleMod]), [
    "tinkerglass-settings\t1",
    "mod\tbackground\tBackground",
    "enum\tbackground\tpicture\ttinkerglass\tBackground\ttinkerglass|Dusk|Aurora|Stars|Contours|Graphite|My picture|DJI picture",
    "live\tbackground\tpicture",
  ].join("\n") + "\n");
});

test("the goggles' build keeps the pixels exact: no fused multiply-add, no libm", () => {
  const unit = manifest.build!.preload!;
  assert.deepEqual(unit.src, ["background.c", "gen.c", "jpeg.c"]);
  assert.ok(unit.cflags!.includes("-ffp-contract=off"));
  assert.ok(!(unit.libs ?? []).includes("m"));
  const gen = readFileSync(resolve(HERE, "../gen.c"), "utf8");
  assert.ok(gen.includes("#pragma STDC FP_CONTRACT OFF"));
  const code = gen.replace(/\/\*[\s\S]*?\*\//g, "");
  const libm = /\b(sqrtf?|sinf?|cosf?|tanf?|expf?|powf?|logf?|floorf?|fmodf?)\s*\(/.exec(code);
  assert.equal(libm?.[0], undefined, "libm functions differ between bionic and glibc");
});

test("every preset is a 1920x1080 baseline JPEG built like DJI's own pictures", () => {
  for (const [name] of presets()) {
    const { jpeg, decoded: j } = render(name);
    assert.deepEqual([j.width, j.height], [W, H], name);
    assert.deepEqual(j.markers, ["SOI", "APP0", "DQT", "DQT", "SOF0", "DHT", "DHT", "DHT", "DHT", "SOS", "EOI"], name);
    assert.deepEqual(j.components, [{ id: 1, sampling: 0x11, table: 0 }, { id: 2, sampling: 0x11, table: 1 }, { id: 3, sampling: 0x11, table: 1 }]);
    assert.deepEqual(j.tables, { "00": 12, "10": 162, "01": 12, "11": 162 }, `${name}: the standard Huffman tables`);
    assert.ok(jpeg.length > 20_000 && jpeg.length < 600_000, `${name}: ${jpeg.length} bytes`);
  }
});

test("the JPEG shows the picture that was drawn", () => {
  for (const [name] of presets()) {
    const { raw, decoded: j } = render(name);
    assert.equal(raw.length, W * H * 3);
    let se = 0;
    for (let i = 0; i < raw.length; i++) se += (raw[i] - j.rgb[i]) ** 2;
    const psnr = 10 * Math.log10((255 * 255) / (se / raw.length));
    assert.ok(psnr > 42, `${name}: PSNR ${psnr.toFixed(1)} dB`);
  }
});

test("the generator is deterministic: the same bytes every time, as recorded", () => {
  assert.equal(Number(/BG_GEN_VERSION (\d+)/.exec(readFileSync(resolve(HERE, "../gen.h"), "utf8"))![1]), GEN_VERSION,
    "new golden values come with a new BG_GEN_VERSION");
  for (const [name] of presets()) {
    const again = join(TMP, `${name}-again.jpg`);
    run(["write", name, again]);
    assert.equal(sha(readFileSync(again)), sha(render(name).jpeg), `${name}: two runs differ`);
    assert.equal(sha(render(name).jpeg), GOLDEN[name], `${name}: the picture changed`);
  }
});

test("dark and calm: white menu text stays readable on every preset", () => {
  // where DJI's home screen draws text straight on the picture (1920x1080): the menu column
  // on the left, the status at the top right, the status bar along the bottom, notifications
  const REGIONS = { menu: [60, 160, 360, 940], status: [1500, 150, 1880, 260], bar: [1250, 940, 1900, 1050], note: [1300, 700, 1800, 900] };
  for (const [name] of presets()) {
    const { raw } = render(name);
    let sum = 0;
    for (let i = 0; i < raw.length; i += 3) sum += luma(raw, i);
    assert.ok(sum / (W * H) < 40, `${name}: mean luma ${(sum / (W * H)).toFixed(1)} (dark draws little power)`);
    for (const [where, [x0, y0, x1, y1]] of Object.entries(REGIONS)) {
      const v: number[] = [];
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) v.push(luma(raw, (y * W + x) * 3));
      v.sort((a, b) => a - b);
      const mean = v.reduce((a, b) => a + b, 0) / v.length, p99 = v[Math.floor(v.length * 0.99)];
      assert.ok(mean < 55, `${name} behind the ${where}: mean luma ${mean.toFixed(1)}`);
      assert.ok(p99 < 80, `${name} behind the ${where}: 99th percentile ${p99.toFixed(0)}`);
    }
  }
});

test("drawing is quick, and other sizes work (the screensaver's pictures are 2304 wide)", () => {
  for (const [name] of presets()) assert.ok(render(name).ms < 2000, `${name}: ${render(name).ms} ms on this machine`);
  for (const [w, h] of [[2304, 1080], [101, 37], [16, 16]]) {
    const f = join(TMP, `size-${w}x${h}.jpg`);
    assert.match(run(["write", "Contours", f, String(w), String(h)])[0][0], /^ok /);
    const j = decodeJpeg(readFileSync(f));
    assert.deepEqual([j.width, j.height], [w, h]);
  }
  assert.deepEqual(run(["write", "Contours", join(TMP, "x.jpg"), "8", "8"])[0], ["error"], "too small");
  assert.deepEqual(run(["write", "Nebula", join(TMP, "x.jpg")])[0], ["error"], "unknown preset");
});

test("choice: a preset, my picture or DJI's; unknown values fall back to the defaults", () => {
  const decide = (picture: string, enabled: string, mine: boolean) => run(["decide", picture, enabled, mine ? "1" : "0"])[0][0];
  for (const [name, slug] of presets()) assert.equal(decide(name, "-", false), slug);
  assert.equal(decide("-", "-", false), "tinkerglass", "nothing set: the tinkerglass default");
  assert.equal(decide("Nebula", "-", true), "tinkerglass", "unknown values");
  assert.equal(decide("aurora", "-", false), "tinkerglass", "names match exactly");
  assert.equal(decide("My picture", "-", true), "mine");
  assert.equal(decide("My picture", "-", false), "stock", "no picture uploaded: DJI's");
  assert.equal(decide("DJI picture", "-", true), "stock");
});

test("choice: settings from mod 2.x keep showing what they showed", () => {
  const decide = (enabled: string, mine: boolean) => run(["decide", "-", enabled, mine ? "1" : "0"])[0][0];
  assert.equal(decide("1", true), "mine", "an uploaded picture");
  assert.equal(decide("-", true), "mine");
  assert.equal(decide("0", true), "stock", "background off");
  assert.equal(decide("1", false), "tinkerglass", "never uploaded: the new default");
});

test("drawn presets are cached under a name with the preset and the generator version", () => {
  const names = presets().map(([n]) => run(["cache", n])[0][0]);
  assert.deepEqual(names, presets().map(([, slug]) => `gen-${slug}-${GEN_VERSION}.jpg`));
  for (const n of names) assert.match(n, /^gen-[a-z]+-\d+\.jpg$/);
});
