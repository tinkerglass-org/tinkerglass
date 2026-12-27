// core.link built for a platform whose host path works in the session's domain
// (TG_SESSION_DOMAIN_ACCESS, the O4 Air Unit / za530): --socket proves the domain is enterable
// before it serves, flipping the enforce byte in /dev/mem if a stock boot left it on, and runs
// every tgd command in-domain. A test seam (TG_TEST_SELINUX_DENIED) stands in for a kernel that
// refuses the domain transition until the enforce byte reads 0.
// Run: pnpm test (or tsx --test device/core/link/test/link-domain.test.ts); Linux and a C compiler.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { linuxC } from "../../../../host/testing.ts";
import { buildHostLink, fakeMem } from "../../../runtime/tgd/test/hostbuild.ts";
import { BootMode, ControlLink, Role } from "../../../../host/core/src/link.ts";
import { readyLine, socketPipe } from "../../../../host/cli/src/adb.ts";
import { connect as netConnect } from "node:net";
import { firmware, firmwareInfo } from "../../../../host/core/src/contract.ts";
import { killAll, tmpDir } from "../../../../host/leftovers.ts";

const { after, before, describe, test } = linuxC;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const BIN = tmpDir("link-dom-bin-");
const LINK = join(BIN, "tinkerglass_link");
const STATE = Number(firmwareInfo(null, "za530").selinuxState![0]);   // 0x11c5998
const ENFORCE = STATE + firmware.selinux_enforce_offset;
const ARMED = 0x01000100;   // a stock boot: signature matches, enforce byte 1

const procs: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 5000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return; await sleep(20); }
  throw new Error(`timed out waiting for ${what}`);
}

before(() => buildHostLink(REPO, LINK, "za530"));
after(async () => { await killAll(procs); });

// logs how core.link entered it (TG_TEST_ENTRY: what the device build does) and its arguments
const FAKE_TGD = `#!/bin/sh\necho "$TG_TEST_ENTRY $@" >> "$TG_ROOT/tgd.log"\nexit 0\n`;

// A root whose /dev/mem holds `word` at the za530 selinux_state address; an installed fake tgd that
// logs each command and exits 0, so a command over the link runs it in-domain.
function makeRoot(word = ARMED): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = realpathSync(tmpDir("link-dom-"));
  const version = join(dir, "vendor/tinkerglass/v1-test");
  mkdirSync(join(version, "bin"), { recursive: true });
  mkdirSync(join(dir, "data/tinkerglass/log"), { recursive: true });
  mkdirSync(join(dir, "data/tinkerglass/state"), { recursive: true });
  writeFileSync(join(version, "bin/tgd"), FAKE_TGD, { mode: 0o755 });
  symlinkSync("v1-test", join(dir, "vendor/tinkerglass/current"));
  fakeMem(dir, { [STATE]: word });
  return { dir, env: { ...process.env, TG_ROOT: dir, TG_TEST_SELINUX_DENIED: "1" } };
}

const enforceByte = (dir: string) => readFileSync(join(dir, "dev/mem"))[ENFORCE];

async function startServer(r: { dir: string; env: NodeJS.ProcessEnv }) {
  const name = `tg-dom-${randomBytes(8).toString("hex")}`;
  const p = spawn(LINK, ["--socket", name], { env: r.env, stdio: ["pipe", "pipe", "pipe"] });
  procs.push(p);
  let out = "";
  p.stdout!.on("data", (b) => { out += b; });
  return { p, name, out: () => out };
}

async function serverLink(r: { dir: string; env: NodeJS.ProcessEnv }) {
  const s = await startServer(r);
  await readyLine(s.p, `listening ${s.name}`, 5000, "the server");
  const sock = netConnect({ path: `\0${s.name}` });
  await new Promise<void>((ok, fail) => { sock.once("connect", ok); sock.once("error", fail); });
  return { p: s.p, link: new ControlLink(socketPipe(sock, s.p, "the server")) };
}

const exited = (p: ChildProcess) => (p.exitCode !== null || p.signalCode !== null ? Promise.resolve(p.exitCode) : new Promise((ok) => p.on("exit", ok)));

describe("core.link --socket, session-domain access (za530)", { timeout: 60_000 }, () => {
  test("a stock boot (enforcing) is flipped before it serves, then a client is served in-domain", async () => {
    const r = makeRoot(ARMED);
    assert.equal(enforceByte(r.dir), 1, "starts enforcing");
    const { p, link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    assert.equal(enforceByte(r.dir), 0, "the enforce byte was flipped before serving");
    assert.match(readFileSync(join(r.dir, "data/tinkerglass/log/tinkerglass.log"), "utf8"), /SELinux permissive \(selinux_state at /);
    await l.close();
    await exited(p);
  });

  test("the connect check waits out the post-flip window the O4 needs, then serves", async () => {
    // On the O4 the flip takes effect only a moment later; a probe right after it is still refused.
    // TG_TEST_SELINUX_SETTLE_MS keeps the domain denied for 300 ms after the byte reads 0, so the
    // connect check only serves because it paces its retries (serve_socket's domain_ready pace).
    const r = makeRoot(ARMED);
    r.env = { ...r.env, TG_TEST_SELINUX_SETTLE_MS: "300" };
    const { p, link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 8000);
    assert.equal(enforceByte(r.dir), 0, "flipped at connect");
    await l.close();
    await exited(p);
  });

  test("firmware whose selinux_state address does not match: refused with enforcing, exit 3", async () => {
    const r = makeRoot(0x12345678);   // no signature matches: nothing to flip
    const s = await startServer(r);
    const before = enforceByte(r.dir);
    assert.equal(await exited(s.p), 3);
    assert.equal(s.out(), "enforcing\n");
    assert.equal(enforceByte(r.dir), before, "the enforce byte is untouched when no address matches");
  });

  test("a command re-flips the byte when a cache writeback re-armed it after connect", async () => {
    const r = makeRoot(ARMED);
    const { p, link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    assert.equal(enforceByte(r.dir), 0, "flipped at connect");
    // a dirty cache-line writeback re-arms enforcing after the server already served
    const mem = join(r.dir, "dev/mem");
    const buf = readFileSync(mem); buf[ENFORCE] = 1; writeFileSync(mem, buf);
    await l.setBoot(BootMode.OFF).catch(() => {});   // runs `tgd disarm` in-domain
    await until(() => existsSync(join(r.dir, "tgd.log")), 5000, "tgd ran");
    assert.match(readFileSync(join(r.dir, "tgd.log"), "utf8"), /disarm/);
    assert.equal(enforceByte(r.dir), 0, "the command re-flipped the byte before running tgd");
    await l.close();
    await exited(p);
  });

  test("the /vendor writers run in the server's own domain; the rest enter the session's", async () => {
    const r = makeRoot(ARMED);
    const { p, link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    const log = () => (existsSync(join(r.dir, "tgd.log")) ? readFileSync(join(r.dir, "tgd.log"), "utf8") : "");
    const stage = await l.newStage();
    mkdirSync(join(r.dir, stage, "files/bin"), { recursive: true });
    writeFileSync(join(r.dir, stage, "files/bin/tgd"), FAKE_TGD, { mode: 0o755 });
    // the fake tgd writes no receipt or state: only how each command was run matters here
    await l.commit(stage, false).catch(() => {});
    await l.settle("v1-test", "0123abcd", false).catch(() => {});
    await l.revert("v1-test", "0123abcd", "v0-test").catch(() => {});
    await l.rollback().catch(() => {});
    await l.uninstall(false).catch(() => {});
    await l.setBoot(BootMode.OFF).catch(() => {});
    await l.start().catch(() => {});
    await until(() => /start --detach/.test(log()), 5000, "the start");
    const entry = (cmd: string) => log().split("\n").find((line) => line.split(" ")[1] === cmd)?.split(" ")[0];
    for (const cmd of ["commit", "settle", "revert", "rollback", "uninstall"]) assert.equal(entry(cmd), "server", cmd);
    assert.equal(entry("disarm"), "shell", "boot start stays in the session's domain, through the shell");
    assert.equal(entry("start"), "direct", "a start execs tgd into the session's domain");
    await l.close();
    await exited(p);
  });

  test("a /vendor writer needs no domain entry: a re-armed enforce byte is left alone", async () => {
    const r = makeRoot(ARMED);
    const { p, link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    const mem = join(r.dir, "dev/mem");
    const buf = readFileSync(mem); buf[ENFORCE] = 1; writeFileSync(mem, buf);
    await l.uninstall(false).catch(() => {});
    assert.match(readFileSync(join(r.dir, "tgd.log"), "utf8"), /^server uninstall/m);
    assert.equal(enforceByte(r.dir), 1, "no flip for a command that stays in the server's domain");
    await l.close();
    await exited(p);
  });
});
