// The marketplace page of the web app, mounted with a fake marketplace proxy and a fake installed snapshot, for
// the browser test of the catalog's repository dropdown. ?scenario=local: as installed, with a local checkout of alpha.
// ?scenario=local-update: a local build 1.5.0 of alpha is installed and the checkout is 2.0.0; ?scenario=local-only: the
// same with nothing listed in the marketplace. ?scenario=installed: alpha is installed from repository A at
// a release the marketplace lists; ?scenario=unlisted: from A at a release it no longer lists. Repositories A and
// B both list alpha 1.0.0. The legacy scenario adds installed mods to the previews catalog.
import { mount } from "svelte";
import { validateManifest } from "../../../core/src/mod/manifest.ts";
import type { ModReleaseMeta } from "../../../core/src/mod/release.ts";
import MarketplaceInstall from "../../src/lib/components/MarketplaceInstall.svelte";
import { app, localMods } from "./app.ts";

const A = "https://github.com/owner-a/alpha-mod";
const B = "https://github.com/owner-b/alpha-mod";
const digest = (letter: string) => letter.repeat(64);
const manifest = (version: string) => validateManifest({
  schema: 3, id: "alpha", name: "Alpha", summary: `Alpha as of ${version}`, version, sdk: "^1.0.0",
  platforms: { zv902: "^1.0.0" }, build: { preload: { src: ["main.c"] } },
});
const repo = (url: string, sha: string) => ({
  url, stars: 1, releases: [{ tag: "v1.0.0", releaseId: 1, mods: { alpha: [{
    assetId: 1, sha256: sha, size: 1, downloads: 1, attestations: [], manifest: manifest("1.0.0"),
  }] } }],
});

function previewRepos(mixed = false) {
  const preview = (id: string) => ({
    tag: "v2.0.0-pr.42", releaseId: 2, prerelease: true,
    mods: { [id]: [{ assetId: 2, sha256: digest("c"), size: 1, downloads: 1, attestations: [], manifest: { ...manifest("2.0.0-pr.42"), id } }] },
  });
  const analog = repo("https://github.com/tinkerglass-org/tinkerglass-mod-analog", digest("a"));
  if (mixed) return [{ ...analog, releases: [preview("alpha")] }, repo(B, digest("b"))];
  return [{ ...analog, releases: [...analog.releases, preview("alpha")] },
    { url: "https://github.com/tinkerglass-org/tinkerglass-mod-sounds", releases: [preview("sounds")] }];
}
const scenario = new URLSearchParams(location.search).get("scenario");
const repos = scenario === "local-only" ? []
  : scenario === "mixed" ? previewRepos(true)
  : scenario === "previews" || scenario === "legacy" ? previewRepos()
  : [repo(A, digest("a")), repo(B, digest("b"))];
const json = (value: unknown) => Response.json(value);
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  if (url.pathname === "/repos") return json({ repos });
  // a mod's page asks for its own repository only
  const own = repos.find((item) => url.pathname === `/repos/${item.url.replace("https://", "")}`);
  if (own) return json(own);
  return new Response("not found", { status: 404 });
};

const listed = scenario !== "unlisted";
const localInstalled = scenario === "local-update" || scenario === "local-only";
if (scenario === "local" || localInstalled) {
  localMods.push({ id: "alpha", directory: "alpha" });
  app.bundle = { meta: { sdk: "1.4.0", mods: [] } };
  app.localBundle = { meta: { sdk: "1.4.0", mods: [{ manifest: manifest("2.0.0") }] }, files: new Map() };
}
app.status.installed = scenario !== "previews";
app.snapshot = !app.status.installed ? null : {
  dir: "/data/tinkerglass", version: "1.0.0",
  mods: scenario === "mixed" ? [{ id: "alpha", version: "0.9.0", release: null }]
    : scenario === "legacy" ? ["alpha", "sounds"].map((id) => ({ id, version: "0.9.0", release: null })) : [{
    id: "alpha", version: listed ? "1.0.0" : "0.9.0",
    release: {
      identity: { schema: 1, source: A, tag: listed ? "v1.0.0" : "v0.9.0", releaseId: 1, assetId: 1, sha256: digest(listed ? "a" : "c") },
      manifest: manifest(listed ? "1.0.0" : "0.9.0"), files: [],
    },
  }],
};
if (localInstalled) {
  app.snapshot.mods = [{ id: "alpha", version: "1.5.0", release: null,
    local: { sha256: digest("d"), meta: { manifest: manifest("1.5.0") } as ModReleaseMeta } }];
}
(globalThis as unknown as { app: typeof app }).app = app;
mount(MarketplaceInstall, { target: document.getElementById("app")! });
