import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { hostC, ccSanitized } from "../../../host/testing.ts";
import { tmpDir } from "../../../host/leftovers.ts";
import { compile } from "svelte/compiler";
import { render } from "svelte/server";
import { needsReload, parseConfig, settingShown, validateManifest } from "../../../host/core/src/mod/manifest.ts";
import { defaultSelection, settingsText } from "../../../host/core/src/plan.ts";
import { device } from "../../../host/core/src/contract.ts";
import contract from "../contract.json" with { type: "json" };

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const manifest = validateManifest(JSON.parse(readFileSync(join(HERE, "../mod.json"), "utf8")));

hostC.test("stock hooks preserve alpha, protected colors, external images and failed loads", () => {
  const tmp = tmpDir("theme-");
  try {
    const bin = join(tmp, "driver");
    ccSanitized(bin, join(HERE, "driver.c"), [
      "-std=gnu11", "-Wall", "-Wextra", "-Werror", "-I", join(ROOT, "device/sdk"),
      ...(process.platform === "linux" ? ["-ldl"] : []),
    ]);
    assert.equal(execFileSync(bin, { encoding: "utf8" }).trim(), "theme hooks passed");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("normal installations select the classic Tinkerglass palette through the settings system", () => {
  const mod = { manifest, files: [] };
  assert.deepEqual(defaultSelection({
    source: "local", files: new Map(),
    meta: { schema: 2, name: "tinkerglass", version: "0.3.0", sdk: device.sdk,
      runtime: { files: [] }, mods: [mod] },
  }), ["themes"]);
  assert.equal(parseConfig(manifest, "").palette, "Tinkerglass");
  assert.equal(needsReload(manifest, ["palette"]), false);
  assert.deepEqual(manifest.config!.palette.options, contract.theme.names);
  assert.match(settingsText([mod]),
    /^enum\tthemes\tpalette\tTinkerglass\tTheme\tOriginal\|Tinkerglass\|Ember\|Ocean\|Violet\|Joshua\|Neon\|Custom$/m);
  assert.match(settingsText([mod]), /^mod\tthemes\tThemes$/m);
  assert.match(settingsText([mod]), /^live\tthemes\tpalette$/m);
  const config = manifest.config!;
  assert.deepEqual(Object.keys(config), ["palette", ...contract.theme.roles]);
  for (const [i, role] of contract.theme.roles.entries()) {
    assert.equal(config[role].default, `#${(contract.theme.tinkerglass[i] & 0xffffff).toString(16).padStart(6, "0")}`);
    assert.equal(config[role].type, "string");
    assert.equal(needsReload(manifest, [role]), false);
    for (const palette of contract.theme.names)
      assert.equal(settingShown(config, config[role], { palette }), palette === "Custom", `${role}: ${palette}`);
  }
});

const luminance = (argb: number) => [16, 8, 0].map((s) => {
  const v = ((argb >>> s) & 255) / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}).reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: number, b: number) =>
  (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);

test("each named palette keeps body text and selected controls readable", () => {
  for (const name of ["tinkerglass", "ember", "ocean", "violet", "joshua", "neon"] as const) {
    const colors = contract.theme[name];
    assert.equal(colors.length, contract.theme.roles.length, name);
    const at = (role: string) => colors[contract.theme.roles.indexOf(role)];
    for (const fg of ["text", "muted"])
      for (const bg of ["card", "rail", "tile", "selection", "chip"])
        assert.ok(contrast(at(fg), at(bg)) >= 4.5, `${name}: ${fg} on ${bg}`);
    assert.ok(contrast(at("accent"), at("accent_ink")) >= 4.5, name);
  }
});

test("web preview shows only the active theme with its real panel, border and accent colors", async () => {
  const source = join(HERE, "../web/Panel.svelte");
  const tmp = mkdtempSync(join(HERE, "../.panel-test-"));
  try {
    const compiled = join(tmp, "Panel.js");
    writeFileSync(compiled, compile(readFileSync(source, "utf8"), { filename: source, generate: "server" }).js.code);
    const { default: Panel, handles } = await import(pathToFileURL(compiled).href);
    assert.deepEqual(handles, contract.theme.roles);
    const html = render(Panel, { props: { manifest } }).body;
    const cards = [...html.matchAll(/<article\b[^>]*data-theme="([^"]+)"[\s\S]*?<\/article>/g)];
    assert.deepEqual(cards.map((c) => c[1]), ["Tinkerglass"]);
    const palettes = Object.fromEntries(Object.entries(contract.theme)
      .filter((entry): entry is [string, number[]] => typeof entry[1][0] === "number"));
    for (const name of contract.theme.names) {
      const selected = render(Panel, { props: { manifest, values: { palette: name } } }).body;
      const previews = [...selected.matchAll(/<article\b[^>]*data-theme="([^"]+)"[\s\S]*?<\/article>/g)];
      assert.equal(previews.length, 1, name);
      assert.equal(previews[0][1], name);
      if (name !== "Custom") assert.doesNotMatch(selected, /type="color"/);
      const palette = palettes[["Original", "Custom"].includes(name) ? "tinkerglass" : name.toLowerCase()];
      for (const [css, role] of [["card", "card"], ["edge", "card_edge"], ["accent", "accent"], ["ink", "accent_ink"]]) {
        const hex = (palette[contract.theme.roles.indexOf(role)] & 0xffffff).toString(16).padStart(6, "0");
        assert.match(previews[0][0], new RegExp(`--${css}:\\s*#${hex}`), name);
      }
    }
    assert.match(cards.find((c) => c[1] === "Tinkerglass")![0], /Default/);
    assert.match(html, /Settings auto-save/);
    assert.doesNotMatch(html, /type="color"/);
    const custom = render(Panel, { props: {
      manifest, values: { ...parseConfig(manifest, ""), palette: "Custom", card: "#123456", accent: "#abcdef" },
    } }).body;
    const pickers = [...custom.matchAll(/<input\b[^>]*type="color"[^>]*>/g)].map((m) => m[0]);
    assert.equal(pickers.length, contract.theme.roles.length);
    for (const role of contract.theme.roles)
      assert.ok(pickers.some((p) => p.includes(`id="themes-${role}"`)), role);
    assert.match(custom, /data-theme="Custom"[^>]*--card:\s*#123456[^>]*--accent:\s*#abcdef/);
    assert.equal([...custom.matchAll(/<article\b/g)].length, 1);
    assert.match(pickers.find((p) => p.includes('id="themes-card"'))!, /value="#123456"/);
    const invalid = render(Panel, { props: {
      manifest, values: { ...parseConfig(manifest, ""), palette: "Custom", card: "#123456789" },
    } }).body;
    assert.match(invalid, /Invalid RGB value for card\. Keeping last valid preview\./);
    assert.match(invalid, /data-theme="Custom"[^>]*--card:\s*#0b1315/);
    assert.doesNotMatch(invalid, /--card:\s*#456789/);
    assert.match(invalid.match(/id="themes-card"[^>]*value="([^"]+)"/)?.[1] ?? "", /#0b1315/);
    const older = render(Panel, { props: {
      manifest: { ...manifest, config: { palette: manifest.config!.palette } },
    } }).body;
    assert.doesNotMatch(older, /type="color"/, "older installed schemas still render without Custom fields");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
