// Host tests for core.link on the flat layout (Goggles N3): what differs there from link.test.ts. The N3 stay enforcing. The
// server a host runs over ADB is in the shell's domain (`su`), the mods are in `dji_services`, and the policy (01.00.0900)
// refuses `su` three things that link.test.ts relies on: connecting to a mod's socket, reading /proc/<pid>/exe of its
// process, signalling it. DENY answers the server like that. So here the mod connects (tg_stream.h with TG_FLAT), and Launch
// and the status go by the lock core.menu takes for each program it starts (tg_applock.h).
// Run: pnpm test (or tsx --test device/core/link/test/link-flat.test.ts); Linux and a C compiler (skipped elsewhere).
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { genHeader } from "../../../../host/cli/src/gen.ts";
import { readyLine, socketPipe } from "../../../../host/cli/src/adb.ts";
import { device } from "../../../../host/core/src/contract.ts";
import { ClientMessage, Code, ControlLink, PROTOCOL, Role, frame, type LinkError, type LinkStream } from "../../../../host/core/src/link.ts";
import { killAll, tmpDir } from "../../../../host/leftovers.ts";
import { linuxC } from "../../../../host/testing.ts";
import { buildHostLink } from "../../../runtime/tgd/test/hostbuild.ts";

const { after, before, describe, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const BIN = tmpDir("link-flat-");
const LINK = join(BIN, "tinkerglass_link"), MOD_STREAM = join(BIN, "mod_stream"), APP = join(BIN, "sleeper"), START = join(BIN, "start"), DENY = join(BIN, "deny.so");
const PROGRAM = "/vendor/tg_demo_app";             // where a mod's program is there (flatBinName)
const OPEN_MS = device.limits.link_stream_open_ms, STALL_MS = device.limits.link_stream_stall_ms;
const procs: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 5000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return; await sleep(10); }
  throw new Error(`timed out waiting for ${what}`);
}

before(() => {
  buildHostLink(REPO, LINK, "zv300");
  writeFileSync(join(BIN, "contract.h"), genHeader("zv300"));
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-include", join(BIN, "contract.h"), "-I", join(REPO, "device/sdk"), "-o", MOD_STREAM,
    join(REPO, "device/core/link/test/mod_stream.c"), "-lpthread"], { stdio: "inherit" });
  writeFileSync(`${APP}.c`, "#include <unistd.h>\nint main(void) { sleep(30); return 0; }\n");
  execFileSync("cc", ["-O1", "-o", APP, `${APP}.c`], { stdio: "inherit" });
  // core.menu's child: takes the lock, then runs the program
  writeFileSync(`${START}.c`, `#include "tg_applock.h"\nint main(int n, char **a) { (void)n; tg_applock_take(a[1]); execv(a[2], a + 2); return 127; }\n`);
  execFileSync("cc", ["-O1", "-D_GNU_SOURCE", "-Wall", "-Wextra", "-Werror", "-I", join(REPO, "device/runtime/common"), "-o", START, `${START}.c`], { stdio: "inherit" });
  writeFileSync(`${DENY}.c`, `#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <signal.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#define REAL(f) ((__typeof__(&f))dlsym(RTLD_NEXT, #f))
/* a socket file is a mod's here; the abstract ones are the host's */
int connect(int fd, const struct sockaddr *a, socklen_t n) {
    if (a->sa_family == AF_UNIX && ((const struct sockaddr_un *)a)->sun_path[0]) { errno = EACCES; return -1; }
    return REAL(connect)(fd, a, n);
}
/* net.core.wmem_max there; a larger buffer takes CAP_NET_ADMIN, which the policy refuses \`su\` */
int setsockopt(int fd, int level, int name, const void *v, socklen_t n) {
    static const int cap = 262144;
    if (level == SOL_SOCKET && name == SO_SNDBUFFORCE) { errno = EPERM; return -1; }
    return REAL(setsockopt)(fd, level, name, level == SOL_SOCKET && name == SO_SNDBUF && *(const int *)v > cap ? &cap : v, n);
}
static int other(const char *p) { return !strncmp(p, "/proc/", 6) && p[6] >= '0' && p[6] <= '9'; }
ssize_t readlink(const char *p, char *b, size_t n) {
    ssize_t r = REAL(readlink)(p, b, n);
    if (r >= 0 && other(p)) { errno = EACCES; return -1; }
    return r;
}
ssize_t __readlink_chk(const char *p, char *b, size_t n, size_t m) { (void)m; return readlink(p, b, n); }
int kill(pid_t p, int s) {
    int r = REAL(kill)(p, 0);
    if (r < 0 || p == getpid()) return r < 0 ? r : REAL(kill)(p, s);
    errno = EACCES;
    return -1;
}
`);
  execFileSync("cc", ["-shared", "-fPIC", "-Wall", "-Werror", "-o", DENY, `${DENY}.c`, "-ldl"], { stdio: "inherit" });
});
after(async () => {
  await killAll(procs);
  rmSync(BIN, { recursive: true, force: true });
});

interface Root { dir: string; run: string; menu?: NodeJS.Timeout }

function makeRoot(): Root {
  const dir = realpathSync(tmpDir("n3-")), data = join(dir, "data/tinkerglass"), run = join(data, "run");
  for (const d of ["run/menu", "run/link", "run/demo", "current", "log", "config", "state"]) mkdirSync(join(data, d), { recursive: true });
  mkdirSync(join(dir, "vendor"));
  copyFileSync(APP, join(dir, PROGRAM));
  writeFileSync(join(data, "current/flat.index"), "tinkerglass-flat 1\nversion 0.0.1\nid 0badc0de\n");
  writeFileSync(join(data, "current/menu"), `demo.app\t100\tDemo\tA demo\t\t${PROGRAM}\t\n`);   // the menu file names the flat path (flat.ts)
  return { dir, run };
}

/** The server as a host runs it over ADB, with `su`'s rights (`denied: false`: under a permissive kernel). */
async function server(r: Root, denied = true) {
  const name = `tg-test-${randomBytes(8).toString("hex")}`;
  const p = spawn(LINK, ["--socket", name], { env: { ...process.env, TG_ROOT: r.dir, ...(denied ? { LD_PRELOAD: DENY } : {}) }, stdio: ["pipe", "pipe", "pipe"] });
  procs.push(p);
  await readyLine(p, `listening ${name}`, 5000, "the server");
  const sock = netConnect({ path: `\0${name}` });
  await new Promise<void>((ok, fail) => { sock.once("connect", ok); sock.once("error", fail); });
  const link = new ControlLink(socketPipe(sock, p, "the server"));
  await link.hello(Role.CLI, "test", 4000);
  return { p, link, raw: (b: Uint8Array) => sock.write(b) };
}

/** mod_stream.c in its own process, built for the N3; listening once this resolves. */
async function modStream(r: Root, mode: "timeout" | "signal" | "echoes" | "flood" | "full") {
  const p = spawn(MOD_STREAM, ["demo", mode], { env: { ...process.env, TG_RUN_ROOT: r.run }, stdio: ["ignore", "pipe", "inherit"] });
  procs.push(p);
  let out = "";
  p.stdout!.on("data", (b: Buffer) => { out += b.toString(); });
  await until(() => out.includes("listening\n"), 5000, "the mod to listen");
  return { p, out: () => out };
}

const exited = (p: ChildProcess) => (p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise<void>((ok) => { p.on("exit", () => ok()); }));
const eofs = (m: { out(): string }) => m.out().split("eof\n").length - 1;

async function echoed(s: LinkStream, size: number) {
  const data = randomBytes(size), got: Uint8Array[] = [];
  await s.send(data);
  for (let have = 0; have < size;) { const b = await s.recv(); got.push(b); have += b.length; }
  assert.ok(Buffer.concat(got).equals(data), `${size} bytes there and back`);
}

const refused = (code: number, text: RegExp) => (e: LinkError) => { assert.equal(e.code, code, e.message); assert.match(e.message, text); return true; };

describe("core.link streams on the flat layout: the mod connects", { timeout: 60_000 }, () => {
  test("two streams at once, either side ends one, nothing is left but the mod's pipe", async () => {
    const r = makeRoot(), mod = await modStream(r, "echoes"), { p, link: l } = await server(r);
    const a = await l.openStream("demo"), b = await l.openStream("demo", mod.p.pid);
    assert.notEqual(a.channel, b.channel);
    await Promise.all([echoed(a, 3 * device.limits.link_stream_chunk + 17), echoed(b, 100_000)]);
    await a.close();
    await until(() => eofs(mod) === 1, 1000, "the mod to see the end of the first");
    await echoed(b, 5);
    const again = await l.openStream("demo");
    await echoed(again, 5);
    assert.deepEqual(readdirSync(join(r.run, "demo")), [device.files.stream_pipe]);
    mod.p.kill("SIGKILL");                         // the mod dies in the middle of two streams
    assert.deepEqual(await Promise.all([b.ended, again.ended]), ["the mod closed the stream", "the mod closed the stream"]);
    const t0 = Date.now();
    await assert.rejects(l.openStream("demo"), refused(Code.NOT_FOUND, /demo offers no stream now/));
    assert.ok(Date.now() - t0 < OPEN_MS / 2, "nobody reads the pipe any more: no wait");
    await l.close();
    await exited(p);
  });

  test("StreamOpen with a pid: only that process may take it", async () => {
    const r = makeRoot(), mod = await modStream(r, "echoes"), { p, link: l } = await server(r);
    await assert.rejects(l.openStream("demo", spawnSync("true").pid!), refused(Code.NOT_FOUND, /the demo instance the client started \(pid \d+\) has exited/));
    await assert.rejects(l.openStream("demo", p.pid), refused(Code.NOT_FOUND, new RegExp(`another demo instance answered \\(pid ${mod.p.pid}, not ${p.pid}\\)`)));
    await until(() => eofs(mod) === 1, 1000, "the refused stream's end");
    // the newest instance has the pipe: an older one that still listens gets nothing any more
    const newer = await modStream(r, "echoes");
    for (let i = 0; i < 8; i++) {
      const s = await l.openStream("demo", newer.p.pid);
      await echoed(s, 1000);
      await s.close();
    }
    await assert.rejects(l.openStream("demo", mod.p.pid), refused(Code.NOT_FOUND, /another demo instance answered/));
    await assert.rejects(l.openStream("nobody"), refused(Code.NOT_FOUND, /nobody offers no stream now/));
    await l.close();
  });

  test("a mod that does not get to its accept in time: busy, and later it skips the names of the tries that were given up", async () => {
    const r = makeRoot(), mod = await modStream(r, "full"), { link: l } = await server(r);
    const t0 = Date.now();
    await assert.rejects(l.openStream("demo"), refused(Code.BUSY, /demo did not take the stream within \d+ ms/));
    assert.ok(Date.now() - t0 >= 3 * (OPEN_MS - 50) && Date.now() - t0 < 3 * OPEN_MS + 1500, `three tries, after ${Date.now() - t0} ms`);
    mod.p.kill("SIGUSR1");                         // its accept reads the old names first
    const s = await l.openStream("demo");
    await exited(mod.p);
    assert.equal(mod.out(), "listening\nopen\n");
    assert.equal(await s.ended, "the mod closed the stream");
    // one that dies before its accept is noticed at once
    const dying = await modStream(r, "full");
    const t1 = Date.now(), open = l.openStream("demo");
    setTimeout(() => dying.p.kill("SIGKILL"), 200);
    await assert.rejects(open, refused(Code.NOT_FOUND, /demo offers no stream now/));
    assert.ok(Date.now() - t1 < OPEN_MS / 2, `after ${Date.now() - t1} ms`);
    await l.close();
  });

  test("a client that comes back before the mod is done with its last one gets its stream at the next try", async () => {
    const r = makeRoot(), mod = await modStream(r, "full"), { link: l } = await server(r);
    const t0 = Date.now(), open = l.openStream("demo");
    await sleep(OPEN_MS + 500);
    mod.p.kill("SIGUSR1");
    const s = await open;
    assert.ok(Date.now() - t0 < OPEN_MS + 1500, `after ${Date.now() - t0} ms`);
    await exited(mod.p);
    assert.equal(mod.out(), "listening\nopen\n", "one stream, not one for each try");
    assert.equal(await s.ended, "the mod closed the stream");
    await l.close();
  });

  test("a StreamOpen still waiting when a new Hello comes publishes no stream", async () => {
    const r = makeRoot(), mod = await modStream(r, "full"), { p, raw } = await server(r);
    const open = ClientMessage.encode({ body: { $case: "request", value: { id: 77, body: { $case: "streamOpen", value: { service: "demo", pid: 0 } } } } }).finish();
    const hello = ClientMessage.encode({ body: { $case: "hello", value: { role: Role.PC_APP, protocol: PROTOCOL, client: "the next client" } } }).finish();
    raw(Buffer.concat([frame(open), frame(hello)]));
    await sleep(300);
    mod.p.kill("SIGUSR1");
    await exited(mod.p);
    assert.equal(mod.out(), "listening\nclosed\n");
    const log = () => readFileSync(join(r.dir, "data/tinkerglass/log/tinkerglass.log"), "utf8");
    await until(() => /hello from "the next client"/.test(log()), 2000, "the Hello");
    assert.doesNotMatch(log(), /stream \d+ to demo/, "the replaced client's stream is not published");
    p.kill("SIGTERM");
  });

  test("a server that dies ends its streams, and the mod takes the next server's", async () => {
    const r = makeRoot(), mod = await modStream(r, "echoes"), first = await server(r);
    await echoed(await first.link.openStream("demo"), 1000);
    first.p.kill("SIGKILL");
    await until(() => eofs(mod) === 1, 1000, "the end of the first server's stream");
    const { link: l } = await server(r);
    await echoed(await l.openStream("demo", mod.p.pid), 1000);
    await l.close();
  });

  test("a mod that falls behind for a moment keeps its stream; one that stops reading loses it, not the connection", async () => {
    const r = makeRoot(), mod = await modStream(r, "echoes"), { link: l } = await server(r);
    const s = await l.openStream("demo"), size = 2 * device.limits.link_stream_buffer;   // four times what the socket takes there
    for (let i = 0; i < 3; i++) {                  // longer than STALL_MS in all: each time counts for itself
      mod.p.kill("SIGSTOP");
      setTimeout(() => mod.p.kill("SIGCONT"), STALL_MS * 0.4);
      await echoed(s, size);
    }
    mod.p.kill("SIGSTOP");
    const t0 = Date.now(), sending = s.send(randomBytes(size));
    sending.catch(() => {});
    assert.equal(await s.ended, "the mod stopped reading");
    assert.ok(Date.now() - t0 >= STALL_MS && Date.now() - t0 < STALL_MS + 1000, `after ${Date.now() - t0} ms`);
    assert.equal((await l.status()).version, "test", "the connection still answers");
    mod.p.kill("SIGCONT");
    await echoed(await l.openStream("demo"), 1000);
    await l.close();
  });

  test("tg_stream_accept: its timeout holds although clients come and give up, and a signal ends the wait", async () => {
    const r = makeRoot(), t0 = Date.now();
    const waiting = await modStream(r, "timeout");
    const pipe = join(r.run, "demo", device.files.stream_pipe), gone = Buffer.concat([Buffer.from("tg-stream-gone"), Buffer.alloc(50)]);
    const again = setInterval(() => writeFileSync(pipe, gone, { flag: "r+" }), 50);
    await until(() => waiting.p.exitCode !== null, 2000, "accept's timeout").finally(() => clearInterval(again));
    assert.equal(waiting.out(), "listening\ntimeout\n");
    assert.ok(Date.now() - t0 >= 200, `after ${Date.now() - t0} ms`);
    const signalled = await modStream(r, "signal");
    const signals = setInterval(() => signalled.p.kill("SIGUSR2"), 100);
    await exited(signalled.p).finally(() => clearInterval(signals));
    assert.equal(signalled.out(), "listening\neintr\n");
  });
});

/** A program as core.menu starts it: with its entry's lock. Resolves once it runs. */
async function startApp(r: Root, entry = "demo.app", program = PROGRAM) {
  const app = spawn(START, [join(r.run, `${device.files.app_lock}${entry}`), join(r.dir, program)], { stdio: "ignore" });
  procs.push(app);
  await until(() => readFileSync(`/proc/${app.pid}/cmdline`, "utf8").startsWith(join(r.dir, program)), 2000, "the app");
  return app;
}

/** core.menu's part: takes each request, starts the program and, `readyMs` later, writes its `ready`. */
function playMenu(r: Root, readyMs?: number) {
  const apps: ChildProcess[] = [], dir = join(r.run, "menu");
  r.menu = setInterval(() => {
    for (const name of readdirSync(dir).filter((f) => f.startsWith("launch-"))) {
      const taken = join(dir, `.taken-${name}`);
      renameSync(join(dir, name), taken);
      unlinkSync(taken);
      const app = spawn(START, [join(r.run, `${device.files.app_lock}demo.app`), join(r.dir, PROGRAM)], { stdio: "ignore" });
      procs.push(app);
      apps.push(app);
      if (readyMs !== undefined) setTimeout(() => writeFileSync(join(r.run, "demo/ready"), `${app.pid}\n`), readyMs);
    }
  }, 10);
  return apps;
}

describe("core.link on the flat layout: Launch and the status", { timeout: 60_000 }, () => {
  test("the menu names the program by its full path in /vendor", async () => {
    const r = makeRoot(), { link: l } = await server(r, false);   // where the process may be looked at
    const app = spawn(join(r.dir, PROGRAM), [], { stdio: "ignore" });
    procs.push(app);
    await until(() => readFileSync(`/proc/${app.pid}/cmdline`, "utf8").includes(PROGRAM), 2000, "the app");
    assert.deepEqual((await l.status()).apps, [{ entry: "demo.app", label: "Demo", pid: app.pid, ready: false }]);
    await l.close();
  });

  test("a program that may not be looked at: ready with the pid it wrote, never an older one's", async () => {
    const r = makeRoot(), { link: l } = await server(r);
    writeFileSync(join(r.run, "demo/ready"), `${spawnSync("true").pid}\n`);   // left by one that is gone
    const apps = playMenu(r, 300);
    try {
      const first = await l.launch({ entry: "demo", readyTimeoutMs: 5000 });
      assert.deepEqual({ pid: first.pid, ready: first.ready }, { pid: apps[0].pid, ready: true });
      assert.deepEqual((await l.status()).apps, [{ entry: "demo.app", label: "Demo", pid: apps[0].pid, ready: true }]);
      const second = await l.launch({ entry: "demo", readyTimeoutMs: 5000 });
      assert.deepEqual({ code: second.code, pid: second.pid }, { code: Code.ALREADY_RUNNING, pid: apps[0].pid });
      assert.equal(apps.length, 1, "nothing was started");
      const replaced = await l.launch({ entry: "demo", replace: true, readyTimeoutMs: 5000 });
      assert.equal(replaced.pid, apps[1].pid, "not the older one, which still runs and whose `ready` was there first");
      clearInterval(r.menu);
      const silent = playMenu(r);                    // one that never says ready
      await assert.rejects(l.launch({ entry: "demo", replace: true, readyTimeoutMs: 300 }), refused(Code.TIMEOUT, /demo\.app started \(pid \d+\) but was not ready after 300 ms/));
      for (const a of [...apps, ...silent]) { a.kill("SIGKILL"); await exited(a); }
      const quick = await l.launch({ entry: "demo" });   // without a wait: started is enough
      assert.deepEqual({ code: quick.code, pid: quick.pid, ready: quick.ready }, { code: Code.OK, pid: silent[1].pid, ready: false });
    } finally { clearInterval(r.menu); }
    await l.close();
  });

  test("an old `ready` whose pid another process has now is not the app", async () => {
    const r = makeRoot(), { link: l } = await server(r);
    const other = spawn(APP, [], { stdio: "ignore" });   // alive, and not one core.menu started
    procs.push(other);
    const app = await startApp(r);
    app.kill("SIGKILL");                           // its lock goes with it; its file stays
    await exited(app);
    writeFileSync(join(r.run, "demo/ready"), `${other.pid}\n`);
    assert.deepEqual((await l.status()).apps, [{ entry: "demo.app", label: "Demo", pid: 0, ready: false }]);
    const apps = playMenu(r, 100);
    try {
      const started = await l.launch({ entry: "demo", readyTimeoutMs: 5000 });
      assert.deepEqual({ code: started.code, pid: started.pid, ready: started.ready }, { code: Code.OK, pid: apps[0].pid, ready: true });
    } finally { clearInterval(r.menu); }
    await l.close();
  });

  test("a mod with two programs and one `ready`: each entry has its own", async () => {
    const r = makeRoot(), second = "/vendor/tg_demo_settings", menu = join(r.dir, "data/tinkerglass/current/menu");
    copyFileSync(APP, join(r.dir, second));
    writeFileSync(menu, `${readFileSync(menu, "utf8")}demo.settings\t200\tSettings\t\t\t${second}\t\n`);
    const { link: l } = await server(r), app = await startApp(r);
    writeFileSync(join(r.run, "demo/ready"), `${app.pid}\n`);
    const both = (pid: number, ready: boolean) => [{ entry: "demo.app", label: "Demo", pid: app.pid, ready: true }, { entry: "demo.settings", label: "Settings", pid, ready }];
    assert.deepEqual((await l.status()).apps, both(0, false));
    const settings = await startApp(r, "demo.settings", second);
    assert.deepEqual((await l.status()).apps, both(settings.pid!, false), "it runs, and `ready` is the other's");
    await l.close();
  });

  test("a program that ends during its start is said at once", async () => {
    const r = makeRoot(), { link: l } = await server(r), apps = playMenu(r);
    const dies = setInterval(() => apps.forEach((a) => a.kill("SIGKILL")), 200);
    try {
      const t0 = Date.now();
      await assert.rejects(l.launch({ entry: "demo", readyTimeoutMs: 8000 }), refused(Code.FAILED, /demo\.app exited during its start/));
      assert.ok(Date.now() - t0 < 2000, `after ${Date.now() - t0} ms`);
    } finally { clearInterval(dies); clearInterval(r.menu); }
    await l.close();
  });
});
