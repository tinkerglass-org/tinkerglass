# Mod proxy

A pull-through cache and CORS proxy for mod releases on GitHub, Forgejo/Gitea (Codeberg) and GitLab. The web app and the CLI
share one catalog: release identity, SHA-256, `mod.json`, download counts, stars and attestation bundles.

It is not an authority: no per-user auth, no signature verification. Whoever runs it can substitute releases, so clients
verify archives themselves (`readModRelease`, the same code as install) and Sigstore bundles against the app's own trust root
(`contract/sigstore-trusted-root.json`), never one from the proxy.

It serves only complete, valid mod releases. Anything else is rejected and never cached.

## Running

```sh
./tg mod proxy [--proxy-port=8787] [--host=127.0.0.1] [--proxy-dir=<dir>] [--proxy-config=<file>]
node host/proxy/src/main.ts [--port=8787] [--host=127.0.0.1] [--dir=<dir>] [--config=<file>] [--prefix=<path>]
```

- Prints `mod proxy at <url>/mods`. SIGINT/SIGTERM cancel outstanding requests, drain the refresh and exit 0.
- Default dir: `$XDG_CACHE_HOME/tinkerglass/mods` (unset or relative: `~/.cache/tinkerglass/mods`).
- Binds loopback by default. Reads and announce are unauthenticated, so anyone who can reach the proxy can read releases of
  private repositories it has fetched: keep it on loopback or put access control in front.
- `--prefix` serves under a path; everything else is a 404 JSON.
- `tg web` starts one on a free loopback port; `tg mod fetch` uses a short-lived one. `--mod-proxy=<url>` points them at a
  running proxy instead.
- In code: `serveProxy()` (`host/proxy/src/server.ts`) over HTTP, or `createProxy()` and `handle(Request)` for tests. `fetch`,
  clock, env and log are injectable.
- NixOS: `nixosModules.mod-proxy` (`nix/mod-proxy.nix`), loopback `:8787`, state in `/var/lib/tinkerglass-mod-proxy`,
  secrets through `environmentFile`.

## HTTP API

Every response has CORS headers (origin `*`; methods `GET, HEAD, POST, OPTIONS`; exposed `content-length, etag, x-mod-tag,
x-mod-sha256`); `OPTIONS` answers 204. JSON responses are `cache-control: no-store`; errors are `{ "error": msg }`.

`<forge>` is the host. `<path>` is namespace(s) plus repository (GitLab subgroups allowed). The literal segment `-` ends it,
so any group or repository name is unambiguous. `<tag>` is a stable SemVer tag (optional `v`, at most 64 characters) or `latest`.

| Route | Result |
|---|---|
| `GET /mods` | `{ mods: Mod[] }`, downloads descending, then URL |
| `GET /mods/<forge>/<path>` | one `Mod`; 404 if never seen (no forge contact) |
| `POST /mods/<forge>/<path>[?tag=<tag>]` | announce: fetch, verify and cache now (default latest); returns the `Mod` |
| `GET\|HEAD /mods/<forge>/<path>/-/releases/<tag>/archive` | the zip |
| `GET /attestations/sha256/<digest>` | stored bundles for a cached artifact |
| `POST /attestations/sha256/<digest>` | add bundles (needs `uploadToken`) |
| `GET /health` | `{ "status": "ok" }` |

Archive responses carry `application/zip`, `etag: "sha256-<digest>"` (`If-None-Match` gives 304), `x-mod-tag` (the resolved
tag) and `x-mod-sha256`. `latest` is `no-cache`; an explicit tag is `public, max-age=31536000, immutable`. Every served
non-HEAD, non-304 response counts as a download.

| Status | Cause |
|---|---|
| 400 | bad path, tag or body; nested owner on a forge without groups; `/` inside a decoded segment |
| 401 | upload without a valid token |
| 404 | unconfigured forge; unknown release, mod or digest; uploads disabled |
| 405 | method not allowed |
| 410 | yanked |
| 413 | archive or upload over the limit |
| 422 | not a valid mod release; invalid bundle |
| 502 | release changed upstream; forge returned a different tag; forge unreachable and nothing cached |

### Data

- **Mod:** `url`, `forge`, `firstSeen`, `lastSeen`, `downloads`, `stars` (number or null), `latest?`, `yanked?`, `releases[]`
  (newest first).
- **Release:** `tag`, `releaseId`, `assetId`, `sha256`, `size`, `manifest` (the release's `mod.json`), `firstSeen`,
  `downloads`, `attestations` (bundle count), `yanked?`.
- **Attestation set:** `{ sha256, bundles: [...], github: { checkedAt, error? } | null }`; `github` is null until a GitHub
  lookup ran.

## Releases

- A release has exactly one `tinkerglass-mod.zip` asset and is validated like an install.
- Size: rejected if the forge-reported size exceeds `maxArchiveBytes`, enforced while streaming, and the actual size and
  digest must match what the forge reports. Cache hits obey the current limit. Upstream JSON is limited to 2 MiB.
- Identity pin: per tag, `(releaseId, assetId, sha256, size)` never changes once recorded. A mismatch is a 502.
- Prereleases and drafts are rejected.
- Yanked releases answer 410 and stay listed, marked.

## Storage and caching

- `<dir>/db.sqlite` (WAL): metadata. `<dir>/sha256/<digest>`: archives. `<dir>/bundles/<id>`: bundles (id is the SHA-256 of
  the canonical JSON). Blobs are immutable, written as temp file plus rename.
- Reads re-hash. A missing or corrupt blob is logged and downloaded again, and must match the recorded digest.
- `latest` is reused for 300 s, then the forge is asked; announce always asks.
- Concurrent identical resolves, downloads and lookups share one operation.
- If the forge fails and the release is cached, the cache is served.

## Forges

| Type | Default API | Auth header | Nested owners |
|---|---|---|---|
| github | `https://api.github.com` (GHES `https://<host>/api/v3`) | `Authorization: Bearer` | no |
| forgejo | `https://<host>/api/v1` | `Authorization: token` | no |
| gitlab | `https://<host>/api/v4` | `PRIVATE-TOKEN` | yes |

Built in: `github.com`, `codeberg.org` (forgejo), `gitlab.com`. Only configured hosts are served.

- HTTPS only, no URL credentials, at most 5 manual redirects, 60 s deadline per request including the body.
- Tokens go only to the forge's site and API origins; redirect targets are fetched without auth.
- Tokens come from the environment: `TG_PROXY_TOKEN_<HOST>` (upper-case, non-alphanumerics to `_`) and `GITHUB_TOKEN` for
  github.com. They are never logged or returned.

## Configuration

A JSON object read once at startup. Unknown keys are rejected; all keys are optional.

| Key | Default |
|---|---|
| `forges` | built-ins; `host -> { type, api? }` merged over them, `api` must be HTTPS |
| `yanked` | `[]`; entries `{ source, tag?, reason? }`, no `tag` yanks the whole mod |
| `refreshSeconds` | 3600; 0 disables refresh |
| `maxArchiveBytes` | `device.limits.ram_bytes` (also the maximum) |
| `uploadToken` | unset disables uploads (404); `TG_PROXY_UPLOAD_TOKEN` also works |

## Refresh

At startup and then every `refreshSeconds`, in the background; failures are logged and retried next cycle, and concurrent
triggers share one run.

1. GitHub discovery: repositories with topic `tinkerglass-mod` (stars descending, at most 1000, archived skipped); resolve the
   latest stable release of each.
2. Re-resolve every cached GitHub mod, even if discovery failed.
3. Fetch GitHub attestations for every cached, non-yanked release digest.
4. Update stars (reusing search results; one request per mod on other forges). A failure keeps the last value.

## Attestations

- Bundles belong to an artifact digest and are shared by every release with it. Duplicates (canonical hash) are stored once.
- Every bundle, fetched or uploaded, must have a basic Sigstore bundle shape and a subject digest equal to the artifact
  digest. There is no signature, certificate or identity check: acceptance means "attests this digest".
- Bundles are only ever added. Empty results, errors and 404 never remove any. At most 100 per digest.
- **GitHub fetch** runs on first cache of a digest, on announce and in the refresh cycle, never on archive or listing
  requests. It reads inline bundles and expiring `bundle_url`s (downloaded immediately, without a token), with at most 10
  pages, 100 bundles and 1 MiB per lookup. Exceeding that, or a pagination loop, fails the whole lookup with nothing stored.
  `github.checkedAt` (and `error`) is recorded, and a failure never blocks serving the archive.
- **Upload:** `POST /attestations/sha256/<digest>` with `Authorization: Bearer <uploadToken>`. The digest must belong to a
  cached, non-yanked release (404 / 410). The body is one bundle or an array, at most 1 MiB (413). All-or-nothing: any invalid
  bundle gives 422. Idempotent. Returns the attestation set.

## Security

- Non-mod content is rejected before caching; storage is content-addressed with a digest recheck on read.
- Blob names are hex digests only; path segments are validated.
- Logs go to stderr, one line per event, without secrets.

## Tests

`host/proxy/test/proxy.test.ts` (run with `pnpm test`); client behaviour is covered in `host/core/test/mod-proxy.test.ts`.
