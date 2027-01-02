// Catalogue artwork, made on demand from cached blobs. Only scaling screenshots needs the optional sharp.
import { bundledIcon } from "../../core/src/mod/icon.ts";
import { readModRelease } from "../../core/src/mod/release.ts";
import type { ReleaseImageRow, ReleaseRow, Store } from "./store.ts";

export const THUMBNAIL_WIDTH = 640;
// Width zero denotes an unscaled menu icon, keyed by the archive digest.
const ICON = 0;
// no SVG (it would be rendered here) and no GIF (it may be animated)
const SCALED = new Set(["image/avif", "image/jpeg", "image/png", "image/webp"]);

/** null: this image stays as it is; undefined: nothing can be scaled here, so nothing to remember. */
async function scale(original: Uint8Array): Promise<Uint8Array | null | undefined> {
  const sharp = await import("sharp").then((module) => module.default, () => undefined);
  if (!sharp) return undefined;
  try {
    const image = sharp(original, { limitInputPixels: 40_000_000 });
    if (((await image.metadata()).pages ?? 1) > 1) return null;
    // the metadata is dropped, so the EXIF orientation has to be applied to the pixels
    const data = await image.autoOrient().resize({ width: THUMBNAIL_WIDTH, withoutEnlargement: true })
      .webp({ quality: 80 }).toBuffer();
    return data.length < original.length ? data : null;
  } catch { return null; }
}

async function icon(archive: Uint8Array) {
  const { meta, files } = await readModRelease(archive);
  return bundledIcon(meta.manifest, files) ?? null;
}

/** Reuse the same queue and blob lifecycle for screenshots and icons from existing releases. */
export function thumbnails(store: Store) {
  const making = new Map<string, Promise<void>>();
  const stored = async (source: string, width: number): Promise<{ sha256: string | null; size: number } | undefined> => {
    const known = store.thumbnail(source, width);
    if (!known?.sha256) return known;
    const file = await store.openBlob(known.sha256);
    await file?.close();
    return file && known;   // a lost or damaged blob is made again
  };
  const make = async ({ sha256, size }: ReleaseImageRow | ReleaseRow, width: number) => {
    try {
      const file = await store.openBlob(sha256);
      if (!file) return;
      try {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(size), 0, size, 0);
        if (bytesRead !== size) return;
        const data = width === ICON ? await icon(buffer) : await scale(buffer);
        if (data !== undefined) store.saveThumbnail(sha256, width, data);
      } finally { await file.close(); }
    } catch { /* a full disk and the like: the original serves, and the next request tries again */ }
  };
  // one at a time: decoding is the proxy's largest use of memory and processor
  let queue = Promise.resolve();
  return async (row: ReleaseImageRow | ReleaseRow): Promise<{ sha256: string; size: number; media_type: string } | undefined> => {
    if ("media_type" in row && !SCALED.has(row.media_type)) return undefined;
    const width = "media_type" in row ? THUMBNAIL_WIDTH : ICON;
    const key = `${row.sha256}:${width}`;
    let known = await stored(row.sha256, width);
    if (!known) {
      let pending = making.get(key);
      if (!pending) {
        making.set(key, pending = queue.then(() => make(row, width)).finally(() => making.delete(key)));
        queue = pending;
      }
      await pending;
      known = await stored(row.sha256, width);
    }
    return known?.sha256 ? { sha256: known.sha256, size: known.size, media_type: width === ICON ? "image/png" : "image/webp" } : undefined;
  };
}
