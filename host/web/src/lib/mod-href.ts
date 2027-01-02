import { resolve } from "$app/paths";
import { modSource } from "#core/mod/source.ts";

/** The permalink of a marketplace release: the address of its page, and of its details dialog. */
export function releaseHref({ source, tag, id, sha256 }: { source: string; tag: string; id: string; sha256: string }): string {
  const { url, owner, repo } = modSource(source);
  return resolve("/mod/[host]/[owner]/[repo]/-/releases/[tag]/mods/[id]/variants/[sha256]",
    { host: new URL(url).hostname, owner, repo, tag, id, sha256 });
}
