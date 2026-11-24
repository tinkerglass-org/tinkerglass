// The service worker: offline use and one version at a time (logic in lib/offline.ts).
// Built by SvelteKit for production only; the page registers it (lib/update.svelte.ts).
import { version } from "$app/env";
import { assets, immutable, prerendered } from "$app/manifest";
import { self } from "$app/service-worker";
import { serviceWorker } from "#web/offline.ts";
import { BUNDLE_PATH, BUNDLE_SHA256 } from "#web/site.ts";

serviceWorker(self, {
  version,
  prerendered: prerendered.map((f) => f.path),
  immutable: immutable.map((f) => f.path),
  assets: assets.map((f) => f.path),
  bundle: BUNDLE_SHA256 ? { path: BUNDLE_PATH, sha256: BUNDLE_SHA256 } : null,
});
