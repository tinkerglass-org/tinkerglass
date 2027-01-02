// Host tests for the hub (core.hub) and its IMU provider: the hub built for the host (-DTG_HOST:
// paths under $TG_ROOT, a fake MCU whose state is the file $TG_ROOT/mcu and whose commands are
// lines in $TG_ROOT/mcu.log), clients built on the SDK helper (device/sdk/tg_hub.h).
// Run: pnpm test (or tsx --test device/core/hub/test/hub.test.ts)
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../../../host/testing.ts";
import { device } from "../../../../host/core/src/contract.ts";
import { genHeader } from "../../../../host/cli/src/gen.ts";
import { fileURLToPath } from "node:url";
import { buildHostTgd, buildHostHub, fakeEnv, makeFakeRoot } from "../../../runtime/tgd/test/hostbuild.ts";
import { killAll, tmpDir } from "../../../../host/leftovers.ts";

const { after, before, describe, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const BIN = tmpDir("hub-bin-");
const HUB = join(BIN, "tinkerglass_hub");
const G2_HUB = join(BIN, "tinkerglass_hub_g2");
const CLIENT = join(BIN, "client");
const TGD = join(BIN, "tgd");
const procs: ChildProcess[] = [];

/** The hub built for the Goggles 2 data layout: the generated zv900 contract header
 *  (TG_LAYOUT_DATA) is force-included before the default SDK header. */
function buildG2Hub(out: string): void {
  const header = join(BIN, "tg_contract_g2.h");
  writeFileSync(header, genHeader("zv900"));
  const hub = join(REPO, "device/core/hub");
  execFileSync("cc", [
    "-DTG_HOST", '-DTG_BUILD_VERSION="test"', "-O1", "-g", "-Wall", "-Wextra", "-Wno-unused-parameter",
    "-Wno-format-truncation", "-std=gnu11", "-include", header, "-I", join(REPO, "device/sdk"),
    "-I", join(REPO, "device/runtime/common"), "-o", out,
    ...["hub", "imu", "clock", "mcu_fake"].map((f) => join(hub, `${f}.c`)),
    join(REPO, "device/runtime/common/tgc.c"), "-lm", "-lpthread",
  ], { stdio: "inherit" });
}

before(() => {
  buildHostHub(REPO, HUB);
  buildG2Hub(G2_HUB);
  buildHostTgd(REPO, TGD);
  execFileSync("cc", ["-O1", "-g", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-I", join(REPO, "device/sdk"),
    "-o", CLIENT, join(REPO, "device/core/hub/test/client.c"), "-lm"], { stdio: "inherit" });
});
after(async () => {
  await killAll(procs);
  rmSync(BIN, { recursive: true, force: true });
});

interface Root { dir: string; env: NodeJS.ProcessEnv }

function makeRoot(env: NodeJS.ProcessEnv = {}): Root {
  const dir = tmpDir("hub-");
  for (const d of ["run/hub", "log"]) mkdirSync(join(dir, "data/tinkerglass", d), { recursive: true });
  const run = join(dir, "data/tinkerglass/run");
  const sock = join(run, "hub/hub.sock");
  const bytes = Buffer.byteLength(sock);
  assert.ok(bytes < 108, `socket path too long for sun_path (${bytes} bytes): ${sock}`);
  return { dir, env: { ...process.env, TG_ROOT: dir, TG_RUN_ROOT: run, ...env } };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 6000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return; await sleep(25); }
  throw new Error(`timed out waiting for ${what}`);
}
const read = (r: Root, p: string) => (existsSync(join(r.dir, p)) ? readFileSync(join(r.dir, p), "utf8") : "");
const mcu = (r: Root) => read(r, "mcu").trim();                       // "on" | "off" | ""
const mcuLog = (r: Root) => read(r, "mcu.log").split("\n").filter(Boolean);
const starts = (r: Root) => mcuLog(r).filter((l) => l.startsWith("start")).length;
const stops = (r: Root) => mcuLog(r).filter((l) => l.startsWith("stop")).length;
const marker = (r: Root) => existsSync(join(r.dir, "data/tinkerglass/run/hub/imu_on"));
const log = (r: Root) => read(r, "data/tinkerglass/log/tinkerglass.log");
const exited = (c: ChildProcess) => new Promise<number | null>((res) => {
  if (c.exitCode !== null || c.signalCode !== null) res(c.exitCode); else c.on("exit", (code) => res(code));
});

async function startHub(r: Root, hub = HUB): Promise<ChildProcess> {
  const h = spawn(hub, [], { env: r.env, stdio: "ignore" });
  procs.push(h);
  await until(() => existsSync(join(r.dir, "data/tinkerglass/run/hub/hub.sock")), 4000, "hub socket");
  return h;
}

interface Client { p: ChildProcess; out: () => string }
function client(r: Root, ...args: string[]): Client {
  const p = spawn(CLIENT, args, { env: r.env, stdio: ["ignore", "pipe", "inherit"] });
  procs.push(p);
  let out = "";
  p.stdout!.on("data", (d) => { out += d; });
  return { p, out: () => out };
}
async function run(r: Root, ...args: string[]): Promise<string> {
  const c = client(r, ...args);
  await exited(c.p);
  return c.out();
}
/** samples counted by a `hold` client so far (it prints a line per 10) */
const held = (c: Client) => [...c.out().matchAll(/samples (\d+)/g)].reduce((s, m) => s + Number(m[1]), 0);

async function stopHub(h: ChildProcess) {
  h.kill("SIGTERM");
  await exited(h);
}

describe("hub: IMU provider", () => {
  test("a subscriber gets the stream at 100 Hz; the first subscriber starts it, the last unsubscribe stops it", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    assert.equal(mcu(r), "", "nothing sent without subscribers");
    const t0 = Date.now();
    const out = await run(r, "a", "sub", "100");
    const ms = Date.now() - t0;
    assert.match(out, /welcome pid=\d+ topics=2\n/);
    assert.match(out, /subscribe 0\n/);
    assert.match(out, /samples 100 first=\d+ last=\d+ gaps=0 events=0\n/);
    assert.match(out, /unsubscribe 0\n/);
    assert.ok(ms > 800 && ms < 4000, `100 samples in ${ms} ms`);
    await until(() => mcu(r) === "off", 3000, "MCU off");
    assert.equal(starts(r), 1);
    assert.equal(stops(r), 1);
    // the hub removes the marker after the MCU acknowledges the stop, a moment after "off"
    await until(() => !marker(r), 3000, "marker removed after the acknowledged stop");
    await stopHub(h);
    assert.equal(stops(r), 1, "nothing more to stop at exit");
  });

  test("fan-out: several clients share one stream; refcounted start and stop; a dead client counts as gone", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const a = client(r, "a", "hold"), b = client(r, "b", "hold");
    await until(() => held(a) >= 50 && held(b) >= 50, 6000, "both clients streaming");
    const c = await run(r, "c", "sub", "50");
    assert.match(c, /samples 50 first=\d+ last=\d+ gaps=0/);
    assert.equal(starts(r), 1, "one MCU start for three subscribers");
    assert.equal(mcu(r), "on");
    a.p.kill("SIGKILL");                                        // dies without unsubscribing
    await exited(a.p);
    const before = held(b);
    await until(() => held(b) >= before + 50, 3000, "b keeps receiving");
    assert.equal(mcu(r), "on", "b still subscribed");
    assert.equal(stops(r), 0);
    b.p.kill("SIGKILL");
    await until(() => mcu(r) === "off", 3000, "MCU off after the last client died");
    assert.deepEqual([starts(r), stops(r)], [1, 1]);
    assert.match(log(r), /client b \(pid \d+\) left/);
    await stopHub(h);
  });

  test("a slow client loses samples, nobody else does", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const fast = client(r, "fast", "hold");
    const slow = client(r, "slow", "slow", "1500", "100");    // reads nothing for 1.5 s, then past its backlog
    await sleep(200);
    const t0 = Date.now();
    const other = await run(r, "other", "sub", "100");
    assert.match(other, /samples 100 .*gaps=0/, "a fast reader misses nothing while another one stalls");
    assert.ok(Date.now() - t0 < 2500, "and is not slowed down");
    await exited(slow.p);
    const m = slow.out().match(/samples (\d+) first=\d+ last=\d+ gaps=(\d+)/);
    assert.ok(m, slow.out());
    assert.equal(Number(m[1]), 100);
    assert.ok(Number(m[2]) > 50, `the slow client missed samples (gaps=${m[2]})`);
    assert.match(fast.out(), /gaps=0/);
    assert.doesNotMatch(fast.out(), /gaps=[1-9]/);
    fast.p.kill("SIGKILL");
    await until(() => mcu(r) === "off", 3000, "MCU off");
    assert.match(log(r), /client slow \(pid \d+\) left after [\d.]+ s: \d+ samples, [1-9]\d* dropped/);
    await stopHub(h);
  });

  test("the hub is killed: its helper sends the stop", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const a = client(r, "a", "hold");
    await until(() => held(a) >= 50, 6000, "streaming");
    h.kill("SIGKILL");
    await until(() => mcu(r) === "off", 3000, "MCU off after the hub died");
    assert.equal(stops(r), 1);
    const helper = mcuLog(r)[0].split(" ")[1];
    assert.equal(mcuLog(r)[1], `stop ${helper}`, "the helper itself (parent-death signal)");
    await until(() => !marker(r), 3000, "marker removed");
    assert.equal(await exited(a.p), 1, "the client saw the hub go");
    assert.match(a.out(), /closed/);
  });

  test("the helper dies: the hub sends the stop, tells the subscribers and starts it again", async () => {
    const r = makeRoot({ TG_TEST_IMU: "crash-once" });
    const h = await startHub(r);
    const a = client(r, "a", "hold");
    await until(() => starts(r) === 2, 8000, "second start");
    const l = mcuLog(r);
    assert.equal(l[0].split(" ")[0], "start");
    assert.equal(l[1].split(" ")[0], "stop", "stop before the new start");
    assert.notEqual(l[1].split(" ")[1], l[0].split(" ")[1], "sent by the stopper, not the dead helper");
    await until(() => mcu(r) === "on", 3000, "MCU on after the restart");   // the state file follows the start line
    await until(() => /event -6/.test(a.out()), 3000, "TG_HUB_E_FAILED event");
    const n = held(a);
    await until(() => held(a) >= n + 50, 4000, "streaming again");
    a.p.kill("SIGKILL");
    await until(() => mcu(r) === "off", 3000, "MCU off");
    assert.match(log(r), /helper killed by signal 11/);
    await stopHub(h);
  });

  test("hub and helper die together: the marker makes the next hub send the stop", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const a = client(r, "a", "hold");
    await until(() => held(a) >= 50, 6000, "streaming");
    const helper = Number(mcuLog(r)[0].split(" ")[1]);
    process.kill(helper, "SIGSTOP");                            // it can't react to its parent's death
    h.kill("SIGKILL");
    await exited(h);
    process.kill(helper, "SIGKILL");
    await sleep(100);
    assert.equal(mcu(r), "on", "the stream outlives both");
    assert.ok(marker(r));
    const h2 = await startHub(r);
    await until(() => mcu(r) === "off", 4000, "stopper of the new hub");
    await until(() => !marker(r), 3000, "marker removed");
    assert.match(log(r), /an earlier helper may have left the MCU stream on/);
    await stopHub(h2);
  });

  test("the helper hangs in its stop: the hub kills it at exit and runs the stopper", async () => {
    const r = makeRoot({ TG_TEST_IMU: "hang" });
    const h = await startHub(r);
    const a = client(r, "a", "hold");
    await until(() => held(a) >= 50, 6000, "streaming");
    const t0 = Date.now();
    await stopHub(h);
    const ms = Date.now() - t0;
    assert.equal(mcu(r), "off");
    assert.ok(ms >= 1400 && ms < 5000, `stopped in ${ms} ms`);
    assert.match(log(r), /helper did not stop in 1500 ms, killing it/);
    assert.match(log(r), /stopper done/);
  });

  function gflyRecord(tick: number, q: [number, number, number, number] = [1, 0, 0, 0]): Buffer {
    const rec = Buffer.alloc(100);
    rec[0] = 0x55;
    rec.writeUInt16LE(100, 1);
    rec.writeUInt16LE(0x4A4D, 4);
    rec.writeUInt32LE(tick >>> 0, 6);
    const payload = Buffer.alloc(88);
    payload.writeFloatLE(q[0], 54); payload.writeFloatLE(q[1], 58);
    payload.writeFloatLE(q[2], 62); payload.writeFloatLE(q[3], 66);
    const key = tick & 0xff;
    for (let j = 0; j < 88; j++) rec[10 + j] = payload[j] ^ key;
    return rec;
  }
  function gflyDir(r: Root): string {
    const dir = join(r.dir, "blackbox/gls_flyctrl");
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  const PM_CONTROL = "sys/bus/platform/devices/f2600000.fg_pm/power/control";
  function gflyAppend(file: string, count: number, startTick = 0): void {
    const fd = openSync(file, "a");
    for (let i = 0; i < count; i++) writeSync(fd, gflyRecord((startTick + i * 19200) >>> 0));
    closeSync(fd);
  }
  /** Append `count` records in slices the hub's client socket holds without dropping samples,
   *  waiting for the `hold` client to consume each slice first (a loaded host is not a slow client). */
  async function gflyStream(file: string, a: Client, already: number, count = 200, startTick = 0): Promise<number> {
    let got = already;
    for (let i = 0; i < count; i += 40) {
      const n = Math.min(40, count - i);
      gflyAppend(file, n, (startTick + i * 19200) >>> 0);
      got += Math.floor(n / 2);
      await until(() => held(a) >= got, 10000, `GFLY samples ${got}`);
    }
    return got;
  }

  test("Goggles 2: GFLY tailer publishes decimated 100 Hz pose, holds fg_pm and restores its original value", async () => {
    const r = makeRoot();
    const dir = gflyDir(r);
    const file = join(dir, "GFLY001.DAT");
    writeFileSync(file, Buffer.alloc(0x100));
    mkdirSync(join(r.dir, dirname(PM_CONTROL)), { recursive: true });
    writeFileSync(join(r.dir, PM_CONTROL), "suspend\n");
    const h = await startHub(r, G2_HUB);
    const a = client(r, "a", "hold");
    await until(() => /subscribe 0/.test(a.out()), 3000, "subscribed");
    await until(() => read(r, PM_CONTROL) === "on\n", 3000, "fg_pm held");
    assert.equal(readFileSync(join(r.dir, PM_CONTROL), "utf8"), "on\n", "O_TRUNC leaves no bytes of the longer original");
    await sleep(250);
    await gflyStream(file, a, 0);
    assert.match(log(r), /Goggles 2: tailing/);
    assert.deepEqual(mcuLog(r), [], "the G2 GFLY path never touches the MCU");
    assert.equal(marker(r), false);
    a.p.kill("SIGKILL");
    await stopHub(h);
    await until(() => read(r, PM_CONTROL) === "suspend\n", 3000, "fg_pm released to the original value");
    assert.equal(readFileSync(join(r.dir, PM_CONTROL), "utf8"), "suspend\n", "the original value is restored exactly");
    assert.deepEqual(mcuLog(r), []);
  });

  test("Goggles 2: without GFLY files the IMU is unavailable, with no MCU traffic", async () => {
    const r = makeRoot();
    const h = await startHub(r, G2_HUB);
    const a = client(r, "a", "hold");
    await until(() => /event -5/.test(a.out()), 3000, "TG_HUB_E_UNAVAILABLE on G2");
    assert.deepEqual(mcuLog(r), [], "neither start nor stop");
    assert.equal(marker(r), false);
    assert.match(log(r), /GFLY files are not readable|helper exited with 3/);
    await sleep(2500);
    assert.deepEqual(mcuLog(r), []);
    assert.equal(starts(r), 0);
    a.p.kill("SIGKILL");
    await stopHub(h);
    assert.deepEqual(mcuLog(r), []);
    const helper = spawnSync(G2_HUB, ["--imu-helper"], { env: r.env, encoding: "utf8" });
    assert.equal(helper.status, 3);
    assert.deepEqual(mcuLog(r), []);
    const stop = spawnSync(G2_HUB, ["-Z"], { env: r.env, encoding: "utf8" });
    assert.equal(stop.status, 0, stop.stderr);
    assert.match(stop.stderr, /Goggles 2 uses the GFLY provider/);
    assert.deepEqual(mcuLog(r), []);
  });

  test("Goggles 2: GFLY rotation picks the highest numeric file and keeps streaming", async () => {
    const r = makeRoot();
    const dir = gflyDir(r);
    const one = join(dir, "GFLY001.DAT");
    writeFileSync(one, Buffer.alloc(0));
    mkdirSync(join(r.dir, dirname(PM_CONTROL)), { recursive: true });
    writeFileSync(join(r.dir, PM_CONTROL), "auto\n");
    const h = await startHub(r, G2_HUB);
    const a = client(r, "a", "hold");
    await until(() => /subscribe 0/.test(a.out()), 3000, "subscribed");
    await until(() => /tailing .*GFLY001\.DAT/.test(log(r)), 3000, "tailing GFLY001");
    const first = await gflyStream(one, a, 0);
    // GFLY002 and GFLY010 appear; the numeric latest is GFLY010, whatever readdir order is
    const two = join(dir, "GFLY002.DAT");
    const ten = join(dir, "GFLY010.DAT");
    writeFileSync(two, Buffer.alloc(0));
    writeFileSync(ten, Buffer.alloc(0));
    await until(() => /switched GFLY file to .*GFLY010\.DAT/.test(log(r)), 15000, "switched to GFLY010");
    assert.doesNotMatch(log(r), /switched GFLY file to .*GFLY002\.DAT/);
    await sleep(100);
    await gflyStream(ten, a, first);
    a.p.kill("SIGKILL");
    await stopHub(h);
    assert.deepEqual(mcuLog(r), []);
    assert.equal(marker(r), false);
  });

  test("Goggles 2: GFLY resyncs past junk and bad quaternions; without an fg_pm file it keeps streaming", async () => {
    const r = makeRoot();
    const dir = gflyDir(r);
    const file = join(dir, "GFLY001.DAT");
    writeFileSync(file, Buffer.alloc(0));
    const h = await startHub(r, G2_HUB);
    const a = client(r, "a", "hold");
    await until(() => /subscribe 0/.test(a.out()), 3000, "subscribed");
    await until(() => /tailing .*GFLY001\.DAT/.test(log(r)), 3000, "tailer started");
    await sleep(250);
    const fd = openSync(file, "a");
    writeSync(fd, Buffer.from([1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12]));
    writeSync(fd, gflyRecord(123, [2, 0, 0, 0]));   // norm 4: rejected, stream continues
    closeSync(fd);
    await gflyStream(file, a, 0);
    assert.doesNotMatch(log(r), /cannot hold fg_pm runtime reference/, "no warning when the control file is absent");
    assert.deepEqual(mcuLog(r), []);
    assert.equal(marker(r), false);
    a.p.kill("SIGKILL");
    await stopHub(h);
    assert.equal(read(r, PM_CONTROL), "", "no fg_pm file is created");
    assert.deepEqual(mcuLog(r), []);
  });

  test("Goggles 2: a failing fg_pm control logs a warning but GFLY still streams", async () => {
    const r = makeRoot();
    const dir = gflyDir(r);
    const file = join(dir, "GFLY001.DAT");
    writeFileSync(file, Buffer.alloc(0));
    mkdirSync(join(r.dir, PM_CONTROL), { recursive: true });   // a directory: readable check true, open fails
    const h = await startHub(r, G2_HUB);
    const a = client(r, "a", "hold");
    await until(() => /subscribe 0/.test(a.out()), 3000, "subscribed");
    await until(() => /cannot hold fg_pm runtime reference/.test(log(r)), 3000, "fg_pm warning");
    await sleep(100);
    await gflyStream(file, a, 0);
    assert.deepEqual(mcuLog(r), []);
    assert.equal(marker(r), false);
    a.p.kill("SIGKILL");
    await stopHub(h);
    assert.deepEqual(mcuLog(r), []);
  });

  test("test:3 unavailable: nothing is started, subscribers hear why, the hub retries", async () => {
    const r = makeRoot({ TG_TEST_IMU: "unavailable" });
    const h = await startHub(r);
    const a = client(r, "a", "hold");
    await until(() => /event -5/.test(a.out()), 3000, "TG_HUB_E_UNAVAILABLE event");
    assert.deepEqual(mcuLog(r), [], "neither start nor stop");
    a.p.kill("SIGKILL");
    await stopHub(h);
    assert.deepEqual(mcuLog(r), []);
  });

  test("packets that are not a unit quaternion are dropped by the helper", async () => {
    const r = makeRoot({ TG_TEST_IMU: "bad" });
    const h = await startHub(r);
    const out = await run(r, "a", "sub", "30");
    assert.match(out, /samples 30 .*gaps=0/, "the client exits with an error on a bad sample");
    await stopHub(h);
  });
});

describe("hub: protocol", () => {
  test("another protocol version is refused cleanly, others keep working", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const out = await run(r, "future", "version", "2");
    assert.match(out, /reply type=0x81 status=-1 version=1 seq=7\nthen closed\n/);
    assert.match(log(r), /speaks hub protocol 2, this hub 1: refused/);
    assert.match(await run(r, "a", "sub", "10"), /samples 10 /);
    await stopHub(h);
  });

  test("garbage and unknown topics are refused", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    assert.match(await run(r, "x", "garbage"), /reply status=-2\nthen closed\n/);
    assert.match(await run(r, "x", "topic", "5"), /subscribe -3\n/);
    assert.equal(mcu(r), "");
    await stopHub(h);
  });

  test("no hub: clients get TG_HUB_E_NOHUB", async () => {
    const r = makeRoot();
    assert.match(await run(r, "a", "sub", "1"), /^open -7 no hub running/);
  });

  test("at most hub_clients_max clients", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const max = 16;
    const cs = Array.from({ length: max }, (_, i) => client(r, `c${i}`, "topic", "5"));
    // `topic` clients exit at once; hold the slots with clients that stay
    for (const c of cs) await exited(c.p);
    const holds = Array.from({ length: max }, (_, i) => client(r, `h${i}`, "hold"));
    await until(() => holds.every((c) => /subscribe 0/.test(c.out())), 6000, "all subscribed");
    assert.match(await run(r, "extra", "sub", "1"), /^open -4 too many hub clients/);
    for (const c of holds) c.p.kill("SIGKILL");
    await until(() => mcu(r) === "off", 3000, "MCU off");
    assert.deepEqual([starts(r), stops(r)], [1, 1]);
    await stopHub(h);
  });

  test("only one hub at a time", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const p = spawnSync(HUB, [], { env: r.env, timeout: 5000 });
    assert.equal(p.status, 1);
    assert.match(log(r), /another hub is running/);
    await stopHub(h);
  });
});

describe("hub: -Z (recovery stopper)", () => {
  test("leaves a running hub's stream alone unless forced; sends the stop when no hub runs", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const a = client(r, "a", "hold");
    await until(() => held(a) >= 50, 6000, "streaming");
    let p = spawnSync(HUB, ["-Z"], { env: r.env, encoding: "utf8" });
    assert.equal(p.status, 0);
    assert.match(p.stderr, /MCU attitude stream belongs to the running hub \(pid \d+\)/);
    assert.equal(mcu(r), "on");
    p = spawnSync(HUB, ["-Z", "-f"], { env: r.env, encoding: "utf8" });
    assert.equal(p.status, 0);
    assert.match(p.stderr, /MCU attitude stop -> imu:2: acknowledged/);
    assert.equal(mcu(r), "off");
    a.p.kill("SIGKILL");
    await stopHub(h);
    p = spawnSync(HUB, ["-Z"], { env: r.env, encoding: "utf8" });
    assert.equal(p.status, 0);
    assert.match(p.stderr, /acknowledged/);
  });
});

describe("hub under tgd", () => {
  /** an install with the real (host) hub, committed by the real (host) tgd */
  function install(): Root {
    const dir = tmpDir("hub-tgd-");
    makeFakeRoot(dir);
    const st = join(dir, "data/tinkerglass/stage");
    const files: [string, Buffer, string, string][] = [
      ["bin/tgd", Buffer.from("tgd"), "0755", "exec"],
      ["lib/loader.so", Buffer.from("loader"), "0644", "lib"],
      ["core/display.so", Buffer.from("display"), "0644", "lib"],
      ["core/bin/tinkerglass_hub", readFileSync(HUB), "0755", "exec"],
    ];
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const lines = ["tinkerglass-index 1", "version 0.1.0", "id 0123abcd", `sdk ${device.sdk}`];
    for (const [path, data, mode, label] of files) {
      mkdirSync(dirname(join(st, "files", path)), { recursive: true });
      writeFileSync(join(st, "files", path), data);
      lines.push(`file ${path} ${mode} ${label} ${sha(data)} ${data.length}`);
    }
    lines.push("preload lib/loader.so", "preload core/display.so", "mod core.display 1.0.0 core", "mod core.hub 1.0.0 core",
      "dir display", "dir hub");
    writeFileSync(join(st, "index"), lines.join("\n") + "\n");
    const env = { ...fakeEnv(dir), TG_RUN_ROOT: join(dir, "data/tinkerglass/run") };
    const c = spawnSync(TGD, ["commit", "/data/tinkerglass/stage"], { env, encoding: "utf8" });
    assert.equal(c.status, 0, c.stdout + c.stderr);
    return { dir, env };
  }

  test("tgd starts the hub with the session; a client streams; a hub crash restarts it; tgd stop stops the MCU", async () => {
    const r = install();
    const s = spawn(TGD, ["start"], { env: r.env, stdio: "ignore" });
    procs.push(s);
    await until(() => existsSync(join(r.dir, "data/tinkerglass/run/hub/hub.sock")), 6000, "hub socket");
    const a = client(r, "a", "hold");
    await until(() => held(a) >= 50, 6000, "streaming");
    const hubPid = Number(read(r, "data/tinkerglass/run/hub/hub.lock").trim());
    process.kill(hubPid, "SIGKILL");                            // a hub crash
    await until(() => mcu(r) === "off", 3000, "the helper stopped the MCU");
    assert.equal(await exited(a.p), 1);
    await until(() => /hub killed by signal 9/.test(log(r)) && /hub started/.test(log(r).split("hub killed")[1] ?? ""),
      6000, "restart");
    await until(() => existsSync(join(r.dir, "data/tinkerglass/run/hub/hub.sock")), 6000, "socket again");
    const b = client(r, "b", "hold");
    await until(() => held(b) >= 50, 6000, "streaming from the new hub");
    assert.equal(mcu(r), "on");
    assert.equal(spawnSync(TGD, ["stop"], { env: r.env, encoding: "utf8" }).status, 0);
    await exited(s);
    assert.equal(mcu(r), "off", "the session's end stopped the stream");
    assert.deepEqual([starts(r), stops(r)], [2, 2]);
    assert.ok(!marker(r));
    assert.equal(await exited(b.p), 1);
  });
});
