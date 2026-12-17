import assert from "node:assert/strict";
import { test } from "node:test";
import type { Args } from "../src/registry.ts";
import { latestRelease, selfUpdate, type SelfUpdateDeps } from "../src/self-update.ts";

const args = (flags: Record<string, string | true> = {}): Args => ({ cmd: "self-update", pos: [], flags: new Map(Object.entries(flags)), json: false });

function run(current: string, latest: string, flags: Record<string, string | true> = {}, code = 0) {
  const lines: string[] = [], installs: string[] = [];
  const deps: SelfUpdateDeps = { current, latest: async () => latest, install: (spec) => { installs.push(spec); return code; } };
  return { lines, installs, done: selfUpdate(args(flags), (h) => lines.push(h), deps) };
}

test("a newer release shows both versions and is installed by tag with pnpm", async () => {
  const r = run("0.5.0", "0.6.0");
  assert.equal(await r.done, 0);
  assert.deepEqual(r.lines, ["update available: 0.5.0 → 0.6.0", "updated 0.5.0 → 0.6.0"]);
  assert.deepEqual(r.installs, ["github:tinkerglass-org/tinkerglass#v0.6.0"]);
});

test("the same or an older release (an unreleased main) skips the update", async () => {
  for (const latest of ["0.5.0", "0.4.0"]) {
    const r = run("0.5.0", latest);
    assert.equal(await r.done, 0);
    assert.deepEqual(r.installs, []);
    assert.match(r.lines[0], new RegExp(`^tinkerglass 0\\.5\\.0 is up to date \\(latest release: ${latest.replace(/\./g, "\\.")}\\)$`));
  }
});

test("--check only reports; --repo names the repository to install from", async () => {
  const check = run("0.5.0", "0.6.0", { check: true });
  assert.equal(await check.done, 0);
  assert.deepEqual(check.installs, []);
  assert.match(check.lines[0], /update available: 0\.5\.0 → 0\.6\.0/);
  const fork = run("0.5.0", "0.6.0", { repo: "me/fork" });
  await fork.done;
  assert.deepEqual(fork.installs, ["github:me/fork#v0.6.0"]);
});

test("a failing pnpm is an error, not an update", async () => {
  await assert.rejects(run("0.5.0", "0.6.0", {}, 1).done, /pnpm could not install tinkerglass 0\.6\.0/);
});

test("GITHUB_TOKEN (or GH_TOKEN) is sent to the API; without one a rate limit says what helps", async () => {
  const seen: (string | undefined)[] = [];
  const get = (async (_url: string, init?: RequestInit) => {
    seen.push((init?.headers as Record<string, string>).authorization);
    return Response.json({ tag_name: "v0.6.0" });
  }) as unknown as typeof fetch;
  await latestRelease("a/b", get, { GITHUB_TOKEN: "t1", GH_TOKEN: "t2" });
  await latestRelease("a/b", get, { GH_TOKEN: "t2" });
  await latestRelease("a/b", get, {});
  assert.deepEqual(seen, ["Bearer t1", "Bearer t2", undefined]);
  const limited = (async () => new Response("", { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(latestRelease("a/b", limited, {}), /HTTP 403 \(rate limited\? set GITHUB_TOKEN\)/);
  await assert.rejects(latestRelease("a/b", limited, { GITHUB_TOKEN: "t" }), /^((?!rate limited).)*$/s);
});

test("the latest release is read from the GitHub API", async () => {
  const seen: string[] = [];
  const get = (async (url: string) => { seen.push(url); return Response.json({ tag_name: "v0.6.0" }); }) as unknown as typeof fetch;
  assert.equal(await latestRelease("tinkerglass-org/tinkerglass", get), "0.6.0");
  assert.deepEqual(seen, ["https://api.github.com/repos/tinkerglass-org/tinkerglass/releases/latest"]);
  await assert.rejects(latestRelease("a/b", (async () => new Response("", { status: 404 })) as unknown as typeof fetch), /HTTP 404/);
  await assert.rejects(latestRelease("a/b", (async () => Response.json({ tag_name: "nightly" })) as unknown as typeof fetch), /no version/);
});
