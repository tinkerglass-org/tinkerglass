// TGF1 sorted binary search, runtime <run>/ui/fonts overrides, and CJK/kinsoku wrapping. Run: pnpm test
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { hostC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";

const { after, before, test } = hostC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const STOCK_FONTS = join(REPO, "device/lib/ui/font");
const TMP = tmpDir("tg-fonts-");
const BIN = join(TMP, "fonts_driver");

interface SyntheticGlyph {
  cp: number;
  adv: number;
  cov?: number;
  w?: number;
  h?: number;
}

/** Build a valid synthetic TGF1 atlas in memory (zero external font assets). */
function buildTgf(glyphs: SyntheticGlyph[], lineH = 40, sizePx = 30): Buffer {
  const header = Buffer.alloc(16);
  header.write("TGF1", 0, "ascii");
  header.writeUInt16LE(sizePx, 4);
  header.writeUInt16LE(lineH, 6);
  header.writeUInt16LE(sizePx, 8);
  header.writeUInt16LE(glyphs.length, 10);
  header.writeUInt32LE(0, 12);

  const table = Buffer.alloc(glyphs.length * 20);
  const bitmaps: Buffer[] = [];
  let off = 0;
  glyphs.forEach((g, i) => {
    const w = g.w ?? 2, h = g.h ?? 2;
    const cov = g.cov ?? 200;
    const e = i * 20;
    table.writeUInt32LE(g.cp >>> 0, e);
    table.writeUInt16LE(w, e + 4);
    table.writeUInt16LE(h, e + 6);
    table.writeInt16LE(0, e + 8);
    table.writeInt16LE(0, e + 10);
    table.writeUInt16LE(g.adv, e + 12);
    table.writeUInt16LE(0, e + 14);
    table.writeUInt32LE(off, e + 16);
    if (w > 0 && h > 0) {
      const bm = Buffer.alloc(w * h, cov);
      bitmaps.push(bm);
      off += bm.length;
    }
  });
  return Buffer.concat([header, table, ...bitmaps]);
}

function writeAtomic(path: string, data: Buffer | string) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

/** Synthetic sorted atlas with ASCII (advance 10) + selected CJK & punctuation (advance 20). */
function buildMixedAtlas(extraText: string, cjkAdv = 20, asciiAdv = 10, cov = 210, lineH = 42): Buffer {
  const map = new Map<number, SyntheticGlyph>();
  for (let cp = 32; cp < 127; cp++) map.set(cp, { cp, adv: asciiAdv, cov });
  for (const ch of "·…–—‹›°×‘’“”（）《》「」『』【】〔〕〈〉、。，．：；？！") {
    const cp = ch.codePointAt(0)!;
    map.set(cp, { cp, adv: cjkAdv, cov });
  }
  for (const ch of extraText) {
    const cp = ch.codePointAt(0)!;
    if (!map.has(cp)) map.set(cp, { cp, adv: cp >= 0x2e80 ? cjkAdv : asciiAdv, cov });
  }
  const sorted = [...map.values()].sort((a, b) => a.cp - b.cp);
  return buildTgf(sorted, lineH, 32);
}

function runDriver(root: string, cmds: string[], fontDir = STOCK_FONTS): string[] {
  const out = execFileSync(BIN, [fontDir], {
    input: cmds.join("\n") + "\n",
    encoding: "utf8",
    env: { ...process.env, TG_ROOT: root },
  });
  return out.trim().split("\n");
}

before(() => {
  execFileSync("cc", [
    "-DTG_HOST", "-O1", "-Wall", "-Wextra", "-Werror", "-Wno-unused-parameter", "-std=gnu11",
    "-I", join(REPO, "device/sdk"), "-I", join(REPO, "device/runtime/common"), "-I", join(REPO, "device/lib/ui"),
    "-o", BIN, join(REPO, "device/lib/ui/test/fonts_driver.c"), "-lm",
  ], { stdio: "inherit" });
});
after(() => rmSync(TMP, { recursive: true, force: true }));

test("sorted and unsorted TGF1 lookup: 4096-glyph binary search, fallback to ?, and corrupt rejection", () => {
  const root = join(TMP, "tgf-check");
  mkdirSync(root, { recursive: true });

  // 4096 strictly sorted glyphs (ASCII '?' plus 4095 CJK codepoints)
  const sortedGlyphs: SyntheticGlyph[] = [
    { cp: 0x3f, adv: 13, cov: 77 }, // '?'
    ...Array.from({ length: 4095 }, (_, i) => ({
      cp: 0x4e00 + i * 2,
      adv: 20 + (i % 7),
      cov: 100 + (i % 150),
    })),
  ];
  const sortedPath = join(root, "sorted.tgf");
  writeFileSync(sortedPath, buildTgf(sortedGlyphs, 44));

  // Unsorted atlas (out of order)
  const unsortedGlyphs: SyntheticGlyph[] = [
    { cp: 0x4e2d, adv: 24, cov: 180 },
    { cp: 0x3f, adv: 11, cov: 66 },
    { cp: 0x41, adv: 12, cov: 123 },
  ];
  const unsortedPath = join(root, "unsorted.tgf");
  writeFileSync(unsortedPath, buildTgf(unsortedGlyphs, 36));

  // Corrupt atlases
  const badMagic = join(root, "bad-magic.tgf");
  writeFileSync(badMagic, "TGF20123456789abcdef");

  const truncated = join(root, "truncated.tgf");
  writeFileSync(truncated, "TGF1short");

  const oobBuf = buildTgf([{ cp: 0x3f, adv: 10, cov: 100 }]);
  oobBuf.writeUInt32LE(99999, 16 + 16); // corrupt glyph bitmap offset past EOF
  const badOffset = join(root, "bad-offset.tgf");
  writeFileSync(badOffset, oobBuf);

  const zeroLineH = buildTgf([{ cp: 0x3f, adv: 10, cov: 100 }], 0);
  const badLineH = join(root, "bad-lineh.tgf");
  writeFileSync(badLineH, zeroLineH);

  const overLimit = join(root, "too-big.tgf");
  writeFileSync(overLimit, Buffer.alloc((4 << 20) + 1));

  const fifoPath = join(root, "fifo.tgf");
  execFileSync("mkfifo", [fifoPath]);

  const out = runDriver(root, [
    `load_one ${sortedPath}`,
    `load_one ${unsortedPath}`,
    `load_one ${badMagic}`,
    `load_one ${truncated}`,
    `load_one ${badOffset}`,
    `load_one ${badLineH}`,
    `load_one ${overLimit}`,
    `load_one ${root}`, // directory, not a regular file
    `load_one ${fifoPath}`, // FIFO must be rejected without blocking
  ]);
  assert.equal(out[0], "load_one=0 sorted=1 count=4096 line_h=44");
  assert.equal(out[1], "load_one=0 sorted=0 count=3 line_h=36");
  for (let i = 2; i < out.length; i++) assert.match(out[i], /^load_one=-1 /, `corrupt case ${i} rejected`);

  // Verify binary search hits first, middle, last, and misses -> '?'
  const overrideDir = join(root, "data/tinkerglass/run/ui/fonts");
  writeAtomic(join(overrideDir, "body.tgf"), buildTgf(sortedGlyphs, 44));
  writeAtomic(join(overrideDir, "small.tgf"), buildTgf(unsortedGlyphs, 36));
  const check = runDriver(root, [
    "info 0",
    "glyph 0 3f",       // first element
    "glyph 0 4e00",     // second element (first CJK)
    "glyph 0 5dfe",     // middle element (0x4e00 + 2047*2)
    "glyph 0 6dfc",     // last element (0x4e00 + 4094*2)
    "glyph 0 4e01",     // missing -> '?'
    "glyph 0 9999",     // above max -> '?'
    "glyph 0 20",       // below min -> '?'
    "info 2",
    "glyph 2 4e2d",     // unsorted hit
    "glyph 2 41",       // unsorted last
    "glyph 2 9999",     // unsorted miss -> '?'
  ]);
  assert.equal(check[0], "info=0 sorted=1 count=4096 line_h=44 ovr=1");
  assert.equal(check[1], "glyph=0 w=2 h=2 adv=13 pix=77");
  assert.equal(check[2], "glyph=0 w=2 h=2 adv=20 pix=100");
  assert.equal(check[3], `glyph=0 w=2 h=2 adv=${20 + (2047 % 7)} pix=${100 + (2047 % 150)}`);
  assert.equal(check[4], `glyph=0 w=2 h=2 adv=${20 + (4094 % 7)} pix=${100 + (4094 % 150)}`);
  assert.equal(check[5], "glyph=0 w=2 h=2 adv=13 pix=77");
  assert.equal(check[6], "glyph=0 w=2 h=2 adv=13 pix=77");
  assert.equal(check[7], "glyph=0 w=2 h=2 adv=13 pix=77");
  assert.equal(check[8], "info=2 sorted=0 count=3 line_h=36 ovr=1");
  assert.equal(check[9], "glyph=0 w=2 h=2 adv=24 pix=180");
  assert.equal(check[10], "glyph=0 w=2 h=2 adv=12 pix=123");
  assert.equal(check[11], "glyph=0 w=2 h=2 adv=11 pix=66");
});

test("runtime <run>/ui/fonts hot-load, throttle, mid-pane safety, corrupt fallback, and removal", () => {
  const root = join(TMP, "hotload");
  mkdirSync(root, { recursive: true });
  const ovrBody = join(root, "data/tinkerglass/run/ui/fonts/body.tgf");

  const atlasA = buildMixedAtlas("中文测试", 24, 12, 180);
  const atlasB = buildMixedAtlas("中文测试", 30, 15, 240);

  // Use a single driver run with staged filesystem mutations via separate assertions:
  // Step 1: no override -> bundled font, pane hash baseline
  const baseline = runDriver(root, ["info 0", "pane Home"]);
  assert.match(baseline[0], /ovr=0$/);
  const baseHash = /pane=([0-9a-f]+)/.exec(baseline[1])![1];

  // Step 2: valid override present at open -> loaded immediately on slot 0 only; pane pixels change
  writeAtomic(ovrBody, atlasA);
  const withA = runDriver(root, ["info 0", "info 1", "width 0 中文", "pane Home"]);
  assert.match(withA[0], /sorted=1 .* ovr=1$/);
  assert.match(withA[1], /ovr=0$/, "untouched slot keeps bundled font");
  assert.equal(withA[2], "width=48");
  const hashA = /pane=([0-9a-f]+)/.exec(withA[3])![1];
  assert.notEqual(hashA, baseHash, "pane redraws with override font pixels");

  // Step 3: throttle + mid-pane guard + live hot swap + corrupt fallback + removal inside one process
  // Prepare a fresh process that starts with atlasA, verifies throttle and mid-pane guard
  const throttle = runDriver(root, [
    "clock 1500",
    "sync 0",         // < 1000 ms since initial sync at t=1000 -> throttled
    "in_pane 1",
    "clock 3000",
    "sync 0",         // mid-pane -> must not sync
    "in_pane 0",
    "sync 0",         // unchanged stamp -> no change
  ]);
  assert.match(throttle[1], /^sync=0 ovr=10000 /);
  assert.match(throttle[4], /^sync=0 ovr=10000 /);
  assert.match(throttle[6], /^sync=0 ovr=10000 /);

  // Corrupt file at open -> falls back to bundled font cleanly and warns once
  writeAtomic(ovrBody, Buffer.from("not-a-valid-tgf"));
  const corrupt = runDriver(root, [
    "info 0",
    "clock 3000",
    "sync 0",         // same bad stamp -> stays on bundled, no extra warning
    "clock 5000",
    "sync 0",
    "pane Home",
  ]);
  assert.match(corrupt[0], /ovr=0$/);
  assert.match(corrupt[2], /^sync=0 ovr=00000 gen=0 warns=1$/);
  assert.match(corrupt[4], /^sync=0 ovr=00000 gen=0 warns=1$/);
  assert.equal(/pane=([0-9a-f]+)/.exec(corrupt[5])![1], baseHash, "corrupt override renders identical bundled frame");

  // Replace corrupt file with atlasB -> loads atlasB
  writeAtomic(ovrBody, atlasB);
  const withB = runDriver(root, ["info 0", "width 0 中文"]);
  assert.match(withB[0], /ovr=1$/);
  assert.equal(withB[1], "width=60");

  // Remove override -> falls back cleanly to bundled font
  rmSync(ovrBody);
  const removed = runDriver(root, ["info 0", "pane Home"]);
  assert.match(removed[0], /ovr=0$/);
  assert.equal(/pane=([0-9a-f]+)/.exec(removed[1])![1], baseHash);
});

test("live pane redraws in place when <run>/ui/fonts appears, changes, breaks, and disappears", async () => {
  const root = join(TMP, "live-switch");
  const ovrBody = join(root, "data/tinkerglass/run/ui/fonts/body.tgf");
  mkdirSync(root, { recursive: true });
  const atlasA = buildMixedAtlas("Home", 24, 12, 180);
  const atlasB = buildMixedAtlas("Home", 30, 16, 240);

  const p = spawn(BIN, [STOCK_FONTS], { env: { ...process.env, TG_ROOT: root } });
  const lines = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
  const cmd = async (c: string) => {
    p.stdin.write(`${c}\n`);
    const next = await lines.next();
    assert.equal(next.done, false, `driver exited early on ${c}`);
    return next.value;
  };
  try {
    const stockPane = await cmd("pane Home");
    assert.match(stockPane, /ovr=0$/);
    const stockHash = /pane=([0-9a-f]+)/.exec(stockPane)![1];

    // Add override: before 1000 ms, throttled; at +1000 ms, swaps live and forces full redraw
    writeAtomic(ovrBody, atlasA);
    await cmd("clock 1500");
    assert.equal(/pane=([0-9a-f]+)/.exec(await cmd("pane Home"))![1], stockHash, "throttled before 1000 ms");

    await cmd("clock 2100");
    const paneA = await cmd("pane Home");
    assert.match(paneA, /ovr=1$/);
    const hashA = /pane=([0-9a-f]+)/.exec(paneA)![1];
    assert.notEqual(hashA, stockHash, "override triggers full redraw on identical screen text");

    // Atomic replacement with a second override
    writeAtomic(ovrBody, atlasB);
    await cmd("clock 3200");
    const paneB = await cmd("pane Home");
    assert.match(paneB, /ovr=1$/);
    const hashB = /pane=([0-9a-f]+)/.exec(paneB)![1];
    assert.notEqual(hashB, hashA);
    assert.notEqual(hashB, stockHash);

    // Corrupt override falls back seamlessly to bundled font
    writeAtomic(ovrBody, Buffer.from("corrupt"));
    await cmd("clock 4300");
    const paneBad = await cmd("pane Home");
    assert.match(paneBad, /ovr=0$/);
    assert.equal(/pane=([0-9a-f]+)/.exec(paneBad)![1], stockHash, "corrupt override restores bundled pixels");

    // Valid override again, then delete -> restores bundled pixels
    writeAtomic(ovrBody, atlasA);
    await cmd("clock 5400");
    assert.equal(/pane=([0-9a-f]+)/.exec(await cmd("pane Home"))![1], hashA);
    rmSync(ovrBody);
    await cmd("clock 6500");
    const paneGone = await cmd("pane Home");
    assert.match(paneGone, /ovr=0$/);
    assert.equal(/pane=([0-9a-f]+)/.exec(paneGone)![1], stockHash, "deleted override restores bundled pixels");
  } finally {
    const exited = new Promise((done) => p.once("exit", done));
    p.stdin.end();
    if (p.exitCode === null && p.signalCode === null) await exited;
  }
});

test("transient I/O failure retries after throttle while permanently invalid files are stamped once", async () => {
  const root = join(TMP, "transient-io");
  const ovrBody = join(root, "data/tinkerglass/run/ui/fonts/body.tgf");
  mkdirSync(root, { recursive: true });
  const atlasA = buildMixedAtlas("中文测试", 24, 12, 180);
  const atlasB = buildMixedAtlas("中文测试", 30, 15, 240);

  const p = spawn(BIN, [STOCK_FONTS], { env: { ...process.env, TG_ROOT: root } });
  const lines = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
  const cmd = async (c: string) => {
    p.stdin.write(`${c}\n`);
    const next = await lines.next();
    assert.equal(next.done, false, `driver exited early on ${c}`);
    return next.value;
  };
  const readCount = async () => Number(/reads=(\d+)/.exec(await cmd("reads"))![1]);

  try {
    // Wait for driver startup (ui_fonts_load) before populating <run>/ui/fonts
    assert.match(await cmd("info 0"), /ovr=0$/);

    // Direct load_font distinguishes transient I/O (-2) from permanent invalid (-1)
    writeAtomic(ovrBody, atlasA);
    await cmd("fail_io 1");
    assert.match(await cmd(`load_one ${ovrBody}`), /^load_one=-2 /);

    // 1. First load hits transient -2: falls back to bundled, warns once, does NOT stamp the file
    await cmd("fail_io 1");
    await cmd("clock 2100");
    assert.equal(await cmd("sync 0"), "sync=0 ovr=00000 gen=0 warns=1");

    // Without touching the file, the next poll window retries and loads atlasA cleanly
    await cmd("clock 3200");
    assert.equal(await cmd("sync 0"), "sync=1 ovr=10000 gen=1 warns=1");
    assert.equal(await cmd("width 0 中文"), "width=48");

    // 2. Replacing a loaded override with a new file that hits transient -2 falls back cleanly
    //    and retries automatically on the next poll window
    writeAtomic(ovrBody, atlasB);
    await cmd("fail_io 1");
    await cmd("clock 4300");
    assert.equal(await cmd("sync 0"), "sync=1 ovr=00000 gen=2 warns=2");

    await cmd("clock 5400");
    assert.equal(await cmd("sync 0"), "sync=1 ovr=10000 gen=3 warns=2");
    assert.equal(await cmd("width 0 中文"), "width=60");

    // 3. Permanently invalid file (-1) stamps the file so later polls neither re-read nor re-warn
    writeAtomic(ovrBody, Buffer.from("not-a-valid-tgf-payload"));
    await cmd("clock 6500");
    assert.equal(await cmd("sync 0"), "sync=1 ovr=00000 gen=4 warns=3");
    const readsAfterBad = await readCount();

    await cmd("clock 7600");
    assert.equal(await cmd("sync 0"), "sync=0 ovr=00000 gen=4 warns=3");
    assert.equal(await readCount(), readsAfterBad, "permanent invalid file must not be re-read");
  } finally {
    const exited = new Promise((done) => p.once("exit", done));
    p.stdin.end();
    if (p.exitCode === null && p.signalCode === null) await exited;
  }
});

test("tg_ui_detail recomputes line height, wrapping and scroll clamp on font_gen change", () => {
  const root = join(TMP, "detail-gen");
  const ovrDir = join(root, "data/tinkerglass/run/ui/fonts");
  const ovrMono = join(ovrDir, "mono.tgf");
  const stagedSmall = join(root, "mono-small.tgf");
  const stagedMid = join(root, "mono-mid.tgf");
  mkdirSync(ovrDir, { recursive: true });

  // 16 words of 20 ASCII chars separated by spaces:
  // - adv=40, lineH=40 -> 1 word/line = 16 lines, vis = floor(437/40) = 10
  // - adv=15, lineH=70 -> 3 words/line = 6 lines, vis = floor(437/70) = 6 (clamps scroll to 0)
  // - adv=20, lineH=80 -> 2 words/line = 8 lines, vis = floor(437/80) = 5 (clamps scroll to 3)
  const words = Array.from({ length: 16 }, (_, i) => `w${String(i).padStart(19, "0")}`).join(" ");
  writeAtomic(ovrMono, buildMixedAtlas("", 40, 40, 200, 40));
  writeAtomic(stagedSmall, buildMixedAtlas("", 20, 15, 210, 70));
  writeAtomic(stagedMid, buildMixedAtlas("", 20, 20, 220, 80));

  // Case A: swap triggers via loop-top ui_fonts_sync -> 16 lines (first=5) clamps to 6 lines (first=0)
  const outA = runDriver(root, [
    "detail_clear",
    "detail_step DOWN 0 0",
    "detail_step DOWN 0 0",
    "detail_step DOWN 0 0",
    "detail_step DOWN 0 0",
    "detail_step DOWN 0 0",
    `detail_step NONE 1100 0 ${stagedSmall} ${ovrMono}`,
    "detail_step OK 0 0",
    `detail ${words}`,
  ]);
  assert.equal(outA[outA.length - 1], "detail=1 frames=0:16:40,1:16:40,2:16:40,3:16:40,4:16:40,5:16:40,0:6:70 gen=2");

  // Case B: font_gen already incremented before loop-top ui_fonts_sync (presync=1, so loop-top
  // ui_fonts_sync returns 0 while throttled): detail still recomputes and clamps first 5 -> 3.
  writeAtomic(ovrMono, buildMixedAtlas("", 40, 40, 200, 40));
  const outB = runDriver(root, [
    "detail_clear",
    "detail_step DOWN 0 0",
    "detail_step DOWN 0 0",
    "detail_step DOWN 0 0",
    "detail_step DOWN 0 0",
    "detail_step DOWN 0 0",
    `detail_step NONE 1100 1 ${stagedMid} ${ovrMono}`,
    "detail_step OK 0 0",
    `detail ${words}`,
  ]);
  assert.equal(outB[outB.length - 1], "detail=1 frames=0:16:40,1:16:40,2:16:40,3:16:40,4:16:40,5:16:40,3:8:80 gen=2");
});

test("line wrapping: pure English unchanged, CJK natural wrap, mixed ASCII+CJK, and kinsoku rules", () => {
  const root = join(TMP, "wrap");
  const ovrDir = join(root, "data/tinkerglass/run/ui/fonts");
  const sample = "甲乙请点击确认是否立即重启眼镜系统。真的吗？！正在保存……请稍候「」按钮（取消）在频段自动扫描模拟图传信号当前固件版本运行正常继续测试";
  const atlas = buildMixedAtlas(sample, 20, 10);
  writeAtomic(join(ovrDir, "body.tgf"), atlas);
  writeAtomic(join(ovrDir, "mono.tgf"), atlas);

  const out = runDriver(root, [
    // 1. Pure English (asciiAdv = 10): "hello world again" -> max_w=110 fits "hello world" (110) then "again"
    "wrap_lines 0 110 hello world again",
    "wrap_all 4 110 hello world again",
    // Pure English word overflow -> breaks at space before overflowing word
    "wrap_lines 0 80 hello world again",
    // Long unbreakable English word -> hard-breaks cleanly at max_w
    "wrap_all 4 50 abcdefghijkl",
    // Explicit newlines and blank paragraphs preserved in both wrap_lines and wrap_all
    "wrap_lines 0 200 first\\n\\nsecond",
    "wrap_all 4 200 first\\n\\nsecond",

    // 2. Pure Chinese (cjkAdv = 20): 6 chars = 120 px, max_w=80 fits 4 chars per line
    "wrap_lines 0 80 模拟图传频段扫描",
    "wrap_all 4 80 模拟图传频段扫描",

    // 3. Mixed CJK + ASCII with spaces: "在 5800 MHz 频段自动扫描"
    // Widths: 在(20) (10) 5800(40) (10) MHz(30) (10) 频(20) 段(20) 自(20) 动(20) 扫(20) 描(20)
    // Up to "在 5800 MHz 频段自" = 20+10+40+10+30+10+20+20+20 = 180; next char 动 -> 200 > 180.
    // Must wrap at "频段自|动扫描", NOT jump back to the space after MHz!
    "wrap_all 4 180 在 5800 MHz 频段自动扫描",
    // Width 100: "在 5800 " = 80, "MHz" = 30 -> 110 > 100 -> must NOT split "MHz", breaks as "在 5800" / "MHz 频段"
    "wrap_all 4 100 在 5800 MHz 频段",

    // 4. Mixed CJK + ASCII without spaces: "版本01.00.0900正常"
    // Widths: 版(20)本(20) 01.00.0900(100) 正(20)常(20)
    // At max_w=110: "版本" (40) + "01.00.0900" (100) = 140 > 110 -> keeps "01.00.0900" intact on line 2!
    "wrap_all 4 110 版本01.00.0900正常",

    // 5. Kinsoku line-start (避头点): "重启系统。" (5*20 = 100) at max_w=80
    // "重启系统" fits (80), "。" overflows -> must pull "统" down so "。" never starts line 2!
    "wrap_lines 0 80 重启系统。",
    "wrap_all 4 80 重启系统。",

    // 6. Consecutive kinsoku line-start: "真的吗？！继续" at max_w=80
    // "真的吗？" = 80 fits, "！" overflows -> must NOT leave "！" alone OR split "？！": breaks as "真的" / "吗？！继" / "续"
    "wrap_all 4 80 真的吗？！继续",
    // Consecutive ellipsis "正在保存……请" at max_w=100 ("正在保存…" = 100 fits, second "…" overflows)
    "wrap_all 4 100 正在保存……请",

    // 7. Kinsoku line-end (避尾点): opening bracket/quote must not dangle at end of line 1
    // "请点击「确认」" at max_w=80: "请点击「" = 80 fits, "确" overflows -> breaks before "「"
    "wrap_all 4 80 请点击「确认」",
    // "点击（取消）" at max_w=60: "点击（" = 60 fits, "取" overflows -> breaks before "（"
    "wrap_lines 0 60 点击（取消）",

    // 8. CJK kinsoku across ASCII spaces (and pure English space wrapping unchanged)
    "wrap_lines 0 50 甲（ 乙",
    "wrap_all 4 50 甲（ 乙",
    "wrap_all 4 60 甲（  乙",
    "wrap_lines 0 50 测试 ！继续",
    "wrap_all 4 50 测试 ！继续",
    "wrap_lines 0 50 测试 ! 继续",
    "wrap_all 4 50 测试 ! 继续",
    "wrap_lines 0 80 status ( active )",
    "wrap_all 4 80 status ( active )",
    "wrap_lines 0 50 wait ! now",
    "wrap_all 4 50 wait ! now",
  ]);

  assert.equal(out[0], "wrap_lines=2|hello world|again");
  assert.equal(out[1], "wrap_all=2|hello world|again");
  assert.equal(out[2], "wrap_lines=3|hello|world|again");
  assert.equal(out[3], "wrap_all=3|abcde|fghij|kl");
  assert.equal(out[4], "wrap_lines=3|first||second");
  assert.equal(out[5], "wrap_all=3|first||second");
  assert.equal(out[6], "wrap_lines=2|模拟图传|频段扫描");
  assert.equal(out[7], "wrap_all=2|模拟图传|频段扫描");
  assert.equal(out[8], "wrap_all=2|在 5800 MHz 频段自|动扫描");
  assert.equal(out[9], "wrap_all=2|在 5800|MHz 频段");
  assert.equal(out[10], "wrap_all=3|版本|01.00.0900|正常");
  assert.equal(out[11], "wrap_lines=2|重启系|统。");
  assert.equal(out[12], "wrap_all=2|重启系|统。");
  assert.equal(out[13], "wrap_all=3|真的|吗？！继|续");
  assert.equal(out[14], "wrap_all=2|正在保|存……请");
  assert.equal(out[15], "wrap_all=2|请点击|「确认」");
  assert.equal(out[16], "wrap_lines=3|点击|（取|消）");
  assert.equal(out[17], "wrap_lines=2|甲|（ 乙");
  assert.equal(out[18], "wrap_all=2|甲|（ 乙");
  assert.equal(out[19], "wrap_all=2|甲|（  乙");
  assert.equal(out[20], "wrap_lines=3|测|试 ！|继续");
  assert.equal(out[21], "wrap_all=3|测|试 ！|继续");
  assert.equal(out[22], "wrap_lines=3|测|试 !|继续");
  assert.equal(out[23], "wrap_all=3|测|试 !|继续");
  assert.equal(out[24], "wrap_lines=2|status (|active )");
  assert.equal(out[25], "wrap_all=2|status (|active )");
  assert.equal(out[26], "wrap_lines=2|wait|! now");
  assert.equal(out[27], "wrap_all=2|wait|! now");
});
