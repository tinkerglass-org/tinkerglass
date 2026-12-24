// The responses of the last catalogue listing, kept in Cache Storage so that the mods page has something to show
// while it loads. They are untrusted input like the network's: replayed, they are parsed and verified again.
const NAME = "tg-catalogue-v1";

export const hasCatalogueCache = (): boolean => typeof caches !== "undefined";

/** Answers from what was kept; fails for anything else, so that a partial copy shows nothing. */
export const cachedFetch: typeof fetch = async (input) => {
  const hit = await (await caches.open(NAME)).match(String(input));
  if (!hit) throw new TypeError("not cached");
  return hit;
};

/** A fetch that keeps the successful answers; `prune` then drops what this listing no longer asked for. */
export function recordingFetch(): { fetch: typeof fetch; prune: () => Promise<void> } {
  const asked = new Set<string>();
  const stored: Promise<unknown>[] = [];
  return {
    fetch: async (input, init) => {
      const url = String(input);
      asked.add(new URL(url).href);
      const response = await fetch(input, init);
      // a full or unavailable store only costs the next visit its head start
      if (response.ok && hasCatalogueCache()) {
        const copy = response.clone();
        stored.push(caches.open(NAME).then((cache) => cache.put(url, copy)).catch(() => {}));
      }
      return response;
    },
    prune: async () => {
      if (!hasCatalogueCache()) return;
      await Promise.all(stored);
      const cache = await caches.open(NAME);
      for (const request of await cache.keys()) if (!asked.has(request.url)) await cache.delete(request);
    },
  };
}
