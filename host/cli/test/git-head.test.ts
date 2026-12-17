import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { headCommit, resolveHead } from "../src/git-head.ts";

const work = mkdtempSync(join(tmpdir(), "tg-git-head-"));
after(() => rmSync(work, { recursive: true, force: true }));
const A = "a".repeat(40), B = "b".repeat(40);
const tree = (name: string) => { const d = join(work, name); mkdirSync(join(d, ".git/refs/heads"), { recursive: true }); return d; };

test("a branch's loose ref, a detached HEAD and a packed ref", () => {
  const loose = tree("loose");
  writeFileSync(join(loose, ".git/HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(loose, ".git/refs/heads/main"), `${A}\n`);
  assert.equal(headCommit(loose), A);

  const detached = tree("detached");
  writeFileSync(join(detached, ".git/HEAD"), `${B}\n`);
  assert.equal(headCommit(detached), B);

  const packed = tree("packed");
  writeFileSync(join(packed, ".git/HEAD"), "ref: refs/heads/users/x/feature\n");
  writeFileSync(join(packed, ".git/packed-refs"), `# pack-refs\n${B} refs/heads/other\n${A} refs/heads/users/x/feature\n^${B}\n`);
  assert.equal(headCommit(packed), A);
});

test("a ref that points at another ref is followed", () => {
  const chain = tree("chain");
  writeFileSync(join(chain, ".git/HEAD"), "ref: refs/heads/alias\n");
  writeFileSync(join(chain, ".git/refs/heads/alias"), "ref: refs/heads/main\n");
  writeFileSync(join(chain, ".git/refs/heads/main"), `${A}\n`);
  assert.equal(headCommit(chain), A);
  writeFileSync(join(chain, ".git/refs/heads/main"), "ref: refs/heads/alias\n");   // a loop
  assert.equal(headCommit(chain), undefined);
});

test("a linked worktree reads its HEAD from its own git dir and the branch from the main one", () => {
  const main = tree("main-repo");
  writeFileSync(join(main, ".git/refs/heads/topic"), `${A}\n`);
  const wtGit = join(main, ".git/worktrees/wt");
  mkdirSync(wtGit, { recursive: true });
  writeFileSync(join(wtGit, "HEAD"), "ref: refs/heads/topic\n");
  writeFileSync(join(wtGit, "commondir"), "../..\n");
  const wt = join(work, "wt");
  mkdirSync(wt);
  writeFileSync(join(wt, ".git"), `gitdir: ${wtGit}\n`);
  assert.equal(headCommit(wt), A);
});

test("no .git, an unborn branch or garbage is no commit", () => {
  assert.equal(headCommit(mkdtempSync(join(work, "none-"))), undefined);
  const unborn = tree("unborn");
  writeFileSync(join(unborn, ".git/HEAD"), "ref: refs/heads/main\n");
  assert.equal(headCommit(unborn), undefined);
  const junk = tree("junk");
  writeFileSync(join(junk, ".git/HEAD"), "nonsense\n");
  assert.equal(headCommit(junk), undefined);
});

test("it agrees with git on a real repository", { skip: spawnSync("git", ["--version"]).status !== 0 }, () => {
  const repo = join(work, "real");
  mkdirSync(repo);
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.email=a@b", "-c", "user.name=a", ...a], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "f"), "x");
  git("add", "f");
  git("commit", "-q", "-m", "one");
  assert.equal(headCommit(repo), git("rev-parse", "HEAD"));
  git("gc", "-q");   // refs go into packed-refs
  assert.equal(headCommit(repo), git("rev-parse", "HEAD"));
  git("worktree", "add", "-q", "-b", "topic", join(work, "real-wt"));
  assert.equal(headCommit(join(work, "real-wt")), git("rev-parse", "topic"));
});

test("a layout it cannot read (reftable) falls back to git", { skip: spawnSync("git", ["init", "--ref-format=reftable", join(work, "probe")]).status !== 0 }, () => {
  const repo = join(work, "reftable");
  execFileSync("git", ["init", "-q", "--ref-format=reftable", "-b", "main", repo]);
  writeFileSync(join(repo, "f"), "x");
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.email=a@b", "-c", "user.name=a", ...a], { encoding: "utf8" }).trim();
  git("add", "f");
  git("commit", "-q", "-m", "one");
  assert.equal(headCommit(repo), undefined);
  assert.equal(resolveHead(repo), git("rev-parse", "HEAD"));
});
