import assert from "node:assert/strict";
import { test } from "node:test";
import { validateManifest } from "../../core/src/mod/manifest.ts";
import { modSource } from "../../core/src/mod/source.ts";
import { NO_TRUST } from "../../core/src/mod/trust.ts";
import { CHANNELS, homeCatalog } from "../src/lib/home.ts";
import { isIos } from "../src/lib/ios.ts";
import type { CatalogMod } from "../src/lib/mod-proxy.ts";

function release(owner: string, id: string, version: string, extra: Partial<CatalogMod> = {}, manifest: object = {}): CatalogMod {
  const m = validateManifest({
    schema: 3, id, name: id, summary: `What ${id} does`, version, sdk: "^1.0.0", platforms: { zv902: "^1.0.0" },
    build: { preload: { src: ["main.c"] } }, maturity: "stable", ...manifest,
  });
  return { source: modSource(`https://github.com/${owner}/tinkerglass-mod-${id}`), tag: `v${version}`, sha256: version.replace(/\D/g, "").padEnd(64, "0"), id,
    name: id, version, summary: m.summary, manifest: m, stars: null, downloads: 0, attestations: [], trust: NO_TRUST, trusted: true, ...extra } as CatalogMod;
}
const ids = (mods: { mod: { id: string } }[]) => mods.map(({ mod }) => mod.id);

test("the start page lists each trusted mod once, the most downloaded first", () => {
  const catalog = homeCatalog([
    release("one", "few", "1.0.0", { downloads: 5 }),
    release("two", "many", "1.0.0", { downloads: 50 }),
    release("two", "many", "1.1.0", { downloads: 50 }),
    release("fork", "many", "9.0.0", { downloads: 1 }),
    release("tinkerglass-org", "many", "1.2.0", { downloads: 90 }),
  ], "zv902", "1.0.0");
  const found = catalog.search("");
  assert.deepEqual(ids(found), ["many", "few"]);
  assert.equal(found[0].mod.source.owner, "tinkerglass-org");
});

test("the counts cover everything listed; the list leaves out unchecked mods and alpha releases", () => {
  const catalog = homeCatalog([
    release("One", "checked", "1.0.0"),
    release("one", "unchecked", "1.0.0", { trusted: false }),
    release("two", "early", "1.0.0", {}, { maturity: "alpha" }),
    release("three", "withdrawn", "1.0.0", { yanked: "broken" }),
  ], "zv902", "1.0.0");
  assert.deepEqual([catalog.mods, catalog.makers], [3, 2]);
  assert.deepEqual(ids(catalog.search("")), ["checked"]);
  assert.deepEqual(ids(catalog.search("WHAT check")), ["checked"]);
  assert.deepEqual(ids(catalog.search("unchecked")), []);
});

test("a release without pictures shows those of an older one", () => {
  const catalog = homeCatalog([release("one", "pics", "1.0.0", {}, { images: ["shot.png"] }), release("one", "pics", "1.1.0")], "zv902", "1.0.0");
  const [{ mod, pictured }] = catalog.search("");
  assert.deepEqual([mod.version, pictured.version], ["1.1.0", "1.0.0"]);
});

test("a mod whose ID was renamed shows once, as the newest", () => {
  const source = modSource("https://github.com/one/tinkerglass-mod-game");
  const catalog = homeCatalog([
    release("one", "old_game", "0.9.0", { source, downloads: 80 }, { name: "Game" }),
    release("one", "game", "0.10.0", { source, downloads: 5 }, { name: "Game" }),
  ], "zv902", "1.0.0");
  assert.deepEqual(ids(catalog.search("")), ["game"]);
});

test("two mods of one repository with the same name both show", () => {
  const source = modSource("https://github.com/one/tinkerglass-mod-games");
  const catalog = homeCatalog([
    release("one", "game_a", "1.0.0", { source }, { name: "Game" }),
    release("one", "game_b", "1.0.0", { source }, { name: "Game" }),
    release("one", "game_b", "0.9.0", { source }, { name: "Game" }),
  ], "zv902", "1.0.0");
  assert.deepEqual(ids(catalog.search("")).sort(), ["game_a", "game_b"]);
  assert.deepEqual(ids(catalog.search("game_b")), ["game_b"]);
});

test("40 analog channels, each named once", () => {
  assert.equal(new Set(CHANNELS.map(({ id }) => id)).size, 40);
  assert.equal(CHANNELS.find(({ id }) => id === "R5")?.mhz, 5806);
});

test("iPads count as iOS although they say Macintosh", (t) => {
  const as = (userAgent: string, maxTouchPoints: number) => {
    t.mock.getter(globalThis, "navigator", () => ({ userAgent, maxTouchPoints }) as Navigator);
    return isIos();
  };
  assert.equal(as("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", 5), true);
  assert.equal(as("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 5), true);
  assert.equal(as("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 0), false);
  assert.equal(as("Mozilla/5.0 (Linux; Android 15)", 5), false);
});
