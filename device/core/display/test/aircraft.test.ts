// core.display when an aircraft connects (aircraft.h): which app has to end, and how long DJI's
// request for the video plane waits for it.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { linuxC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";

const { after, before, test } = linuxC;

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = tmpDir("aircraft-");
const BIN = join(TMP, "aircraft"), APP = join(TMP, "app");
before(() => {
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-D_GNU_SOURCE", "-o", BIN, resolve(HERE, "aircraft_driver.c")]);
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-D_GNU_SOURCE", "-o", APP, resolve(HERE, "aircraft_app.c"), "-lpthread"]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

/** An app running `script`, a lease line for it, and what core.display makes of that. */
async function clear(script: string, line: (pid: number) => string, wait = 2000) {
  const app = spawn("sh", ["-c", `${script.replace("READY", "echo ready")}`], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(app, "exit");
  try {
    await once(app.stdout!, "data");
    const { stdout } = await promisify(execFile)(BIN, [line(app.pid!), String(wait)]);
    const [result, pid, ms] = stdout.trim().split(" ").map(Number);
    return { result, own: pid === app.pid, ms, alive: app.exitCode === null && app.signalCode === null };
  } finally {
    app.kill("SIGKILL");
    await exited;
  }
}
const LIVES = "READY; exec sleep 60 >&-";

test("an app that hides the UI is asked to end, whatever its lease's line looks like", async () => {
  for (const line of [(p: number) => `${p}\n`, (p: number) => `${p} alpha=0 keys=28,158        \n`]) {
    const r = await clear(LIVES, line);
    assert.equal(r.result, 1);
    assert.ok(r.own && r.ms < 500, JSON.stringify(r));
  }
});

test("the wait lasts until the app has closed", async () => {
  const r = await clear("trap 'sleep 0.4; exit 0' TERM; READY; while :; do sleep 0.02; done", (p) => `${p} alpha=0`);
  assert.equal(r.result, 1);
  assert.ok(r.ms >= 380 && r.ms < 1500, JSON.stringify(r));
});

test("an app counts as gone only when its last thread is, not when its first one is a zombie", async () => {
  const r = await clear(`exec ${APP}`, (p) => `${p} alpha=0`);
  assert.equal(r.result, 1);
  assert.ok(r.ms >= 380 && r.ms < 1500, JSON.stringify(r));
});

test("an app that does not end holds DJI up for the limit only, and is not killed", async () => {
  const r = await clear("trap '' TERM; READY; while :; do sleep 0.02; done", (p) => `${p}\n`, 300);
  assert.deepEqual({ ...r, ms: 0 }, { result: 0, own: true, ms: 0, alive: true });
  assert.ok(r.ms >= 300 && r.ms < 600, JSON.stringify(r));
});

test("an app that shows the UI goes on, unless its line asks to be closed", async () => {
  const analog = await clear(LIVES, (p) => `${p} alpha=255 keys=103\n`);
  assert.deepEqual([analog.result, analog.alive], [-2, true]);
  assert.equal((await clear(LIVES, (p) => `${p} alpha=128 keys=158 aircraft=close  \n`)).result, 1);
});

test("a line without a pid, or with one no app can have, asks nobody; an app already gone is not waited for", () => {
  for (const line of ["", "\n", "alpha=0", "0\n", "1\n", "-1\n"])
    assert.match(execFileSync(BIN, [line, "300"], { encoding: "utf8" }), /^-2 0 0$/m, JSON.stringify(line));
  assert.match(execFileSync(BIN, ["2147483647 alpha=0", "300"], { encoding: "utf8" }), /^1 2147483647 \d$/m);
});

test("a pid too large for a process is nobody's, not every process's", () => {
  for (const pid of ["2147483648", "4294967295", "4294967294", "99999999999999999999"])
    assert.equal(execFileSync(BIN, [`${pid} alpha=0`], { encoding: "utf8" }), "0\n", pid);
});

test("an app that gave up its lease just now is waited for, but not asked", async () => {
  // SIGTERM would end this one at once, with the wait far below 400 ms
  const app = spawn("sh", ["-c", "echo ready; exec sleep 0.6 >&-"], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(app, "exit");
  await once(app.stdout!, "data");
  const { stdout } = await promisify(execFile)(BIN, ["", "2000", `${app.pid} alpha=0`, "0"]);
  const [result, pid, ms] = stdout.trim().split(" ").map(Number);
  assert.deepEqual([result, pid], [1, app.pid]);
  assert.ok(ms >= 400 && ms < 1500, stdout);
  assert.deepEqual(await exited, [0, null]);
});

test("without a lease, nobody is waited for when the last app let go long ago, showed the UI or has ended", async () => {
  const app = spawn("sleep", ["60"], { stdio: "ignore" });
  const exited = once(app, "exit");
  try {
    for (const last of [[`${app.pid} alpha=0`, "1500"], [`${app.pid} alpha=255`, "0"], ["2147483647 alpha=0", "0"]])
      assert.match(execFileSync(BIN, ["", "300", ...last], { encoding: "utf8" }), /^-2 0 0$/m, last.join());
    assert.equal(app.exitCode ?? app.signalCode, null);
  } finally {
    app.kill("SIGKILL");
    await exited;
  }
});
