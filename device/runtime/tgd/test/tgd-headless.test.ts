// tgd built for a headless platform without boot start (dt501: TG_HEADLESS, TG_NO_BOOT_TRIGGER from
// its contract header): the session runs core processes and services only, never touches a stock UI,
// refuses tgd arm, and never plants /cache/upgrade_test.
// Run: pnpm test (or tsx --test device/runtime/tgd/test/tgd-headless.test.ts)
import "./headless-platform.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { device, firmwareInfo } from "../../../../host/core/src/contract.ts";
import { FAKE_LINK } from "./hostbuild.ts";
import { PLATFORM, makeRoot, stage, tgd, read, ctl, until, session, exited, describe, test } from "./tgd.fixture.ts";

const SVC = [
  "#!/bin/sh",
  "mkdir -p \"$TG_RUN_DIR\"",
  "echo $$ > \"$TG_RUN_DIR/pid\"",
  "printf '%s %s\\n' \"$TG_MOD_ID\" \"$TG_RUN_DIR\" >> \"$TG_RUN_DIR/started\"",
  "printf '%s' \"$TG_CONFIG_FILE\" > \"$TG_RUN_DIR/config\"",
  "trap 'printf stopped > \"$TG_RUN_DIR/stopped\"; exit 0' TERM",
  "while true; do sleep 1; done",
  "",
].join("\n");

const sessionText = (r: Parameters<typeof tgd>[0]) => String((tgd(r, "status").session as { text: unknown }).text);
const healthy = (r: Parameters<typeof tgd>[0]) => / ui 0, healthy, /.test(sessionText(r));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("headless session (dt501)", () => {
  test("the build is dt501's headless build", () => {
    assert.equal(PLATFORM, "dt501");
    assert.equal(firmwareInfo(null, PLATFORM).headless, true);
  });

  test("starts, becomes healthy, settles and stops without touching the stock UI", async () => {
    const r = makeRoot();
    const c = tgd(r, "commit", stage(r, { link: FAKE_LINK }));
    assert.equal(c.ok, true, c.error);
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => healthy(r));
    assert.match(read(r, "data/tinkerglass/run/health"), /^pid=\d+ loaded=0 expected=0 frames=-1 t=\d+ headless=1$/m);
    assert.equal(read(r, "ui.log"), "", "never spawns dji_glasses");
    assert.match(read(r, "link.log"), /^start pid=\d+ dir=/m, "the link runs");
    const settle = tgd(r, "settle", String(c.dir), String(c.install_id), "disarm");
    assert.equal(settle.ok, true, `a headless session (ui=0) is healthy for settle: ${settle.error}`);
    assert.equal(tgd(r, "stop").ok, true);
    assert.doesNotMatch(ctl(r), /dji_glasses/, "stop never starts or stops the stock UI");
  });

  test("a supervised service gets its mod paths and stops with the session", async () => {
    const r = makeRoot();
    assert.equal(tgd(r, "commit", stage(r, { services: { demo_svc: SVC } })).ok, true);
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => existsSync(join(r.dir, "data/tinkerglass/run/demo_svc/started")));
    await until(() => healthy(r));
    assert.match(read(r, "data/tinkerglass/run/demo_svc/started").trim(), /^demo_svc .*\/run\/demo_svc$/);
    assert.equal(read(r, "data/tinkerglass/run/demo_svc/config"), join(r.dir, "data/tinkerglass/config/demo_svc.conf"));
    assert.equal(tgd(r, "stop").ok, true);
    await until(() => read(r, "data/tinkerglass/run/demo_svc/stopped") === "stopped");
  });

  test("a reload restarts the services from the index and advances started only on replacement", async () => {
    const r = makeRoot();
    const startedOf = () => Number(/ started=(\d+) /.exec(read(r, "data/tinkerglass/run/session"))?.[1]);
    assert.equal(tgd(r, "commit", stage(r, { services: { demo_svc: SVC } })).ok, true);
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => / healthy=0 /.test(read(r, "data/tinkerglass/run/session")));
    const startedBefore = startedOf();
    await until(() => healthy(r));
    assert.equal(startedOf(), startedBefore, "healthy=1 keeps the generation's started timestamp");
    const first = Number(read(r, "data/tinkerglass/run/demo_svc/pid"));
    writeFileSync(join(r.dir, "data/tinkerglass/run/reload.req"), "host\n");
    await until(() => read(r, "data/tinkerglass/run/demo_svc/started").trim().split("\n").length === 2);
    await until(() => healthy(r));
    assert.ok(startedOf() > startedBefore, "reload strictly advances started");
    assert.notEqual(Number(read(r, "data/tinkerglass/run/demo_svc/pid")), first);
    assert.equal(alive(first), false);
    assert.equal(tgd(r, "stop").ok, true);
  });

  test("a reload whose index cannot be read keeps the services running and reports no false health", async () => {
    const r = makeRoot();
    const c = tgd(r, "commit", stage(r, { services: { demo_svc: SVC } }));
    assert.equal(c.ok, true);
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => healthy(r));
    const pid = Number(read(r, "data/tinkerglass/run/demo_svc/pid"));
    const index = join(r.dir, "vendor/tinkerglass", String(c.dir), "index");
    const good = readFileSync(index, "utf8");
    writeFileSync(index, "not an index\n");
    try {
      writeFileSync(join(r.dir, "data/tinkerglass/run/reload.req"), "host\n");
      await until(() => /reload: cannot read the index .*; the session keeps running/.test(read(r, "data/tinkerglass/log/tinkerglass.log")));
      assert.equal(alive(pid), true, "the service was not stopped");
      assert.equal(read(r, "data/tinkerglass/run/demo_svc/started").trim().split("\n").length, 1, "and not restarted");
      assert.equal(healthy(r), true, "the session it kept is still the healthy one");
    } finally {
      writeFileSync(index, good);
    }
    assert.equal(tgd(r, "stop").ok, true);
  });

  test("arm is refused and a leftover armed flag neither plants a trigger nor starts a boot session", async () => {
    const r = makeRoot();
    assert.equal(tgd(r, "commit", stage(r, { link: FAKE_LINK })).ok, true);
    const arm = tgd(r, "arm");
    assert.equal(arm.ok, false);
    assert.match(String(arm.error), /start at power-on is not supported/);
    const cacheBlock = join(r.dir, device.paths.cache_dir, device.files.cache_block);
    assert.equal(existsSync(cacheBlock), false);

    mkdirSync(join(r.dir, "data/tinkerglass/state"), { recursive: true });
    writeFileSync(join(r.dir, "data/tinkerglass/state/armed"), "armed\n");
    assert.equal(await exited(session(r, "boot")), 0);
    assert.equal(existsSync(cacheBlock), false, "no /cache trigger planted");
    assert.equal(read(r, "link.log"), "", "boot did not start the session");
    assert.match(read(r, "data/tinkerglass/log/tinkerglass.log"), /boot: start at power-on is not supported on this platform/);
    assert.equal(tgd(r, "disarm").ok, true, "disarm stays available");
  });

  test("unresponsive services share a single TERM deadline on stop", async () => {
    const r = makeRoot();
    r.env.TG_TEST_HUB_STOP_MS = "500";
    const ignoreTerm = [
      "#!/bin/sh",
      "mkdir -p \"$TG_RUN_DIR\"",
      "echo $$ > \"$TG_RUN_DIR/pid\"",
      "trap '' TERM",
      "while true; do sleep 1; done",
      "",
    ].join("\n");
    const services = { svc1: ignoreTerm, svc2: ignoreTerm, svc3: ignoreTerm };
    assert.equal(tgd(r, "commit", stage(r, { services })).ok, true);
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => Object.keys(services).every((id) => existsSync(join(r.dir, `data/tinkerglass/run/${id}/pid`))));
    await until(() => healthy(r));
    const t0 = Date.now();
    assert.equal(tgd(r, "stop").ok, true);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1300, `expected parallel STOP_MS deadline (<1300 ms), took ${elapsed} ms`);
  });

  test("a service that exits before the health check fails headless health", async () => {
    const r = makeRoot();
    r.env.TG_TEST_HUB_RESTART_MS = "5000";
    r.env.TG_TEST_HEALTH_MS = "400";
    const exitsSoon = [
      "#!/bin/sh",
      "mkdir -p \"$TG_RUN_DIR\"",
      "echo $$ > \"$TG_RUN_DIR/pid\"",
      "sleep 0.1",
      "exit 0",
      "",
    ].join("\n");
    assert.equal(tgd(r, "commit", stage(r, { services: { dying_svc: exitsSoon } })).ok, true);
    const c = session(r, "start");
    const code = await exited(c);
    assert.equal(code, 1, "session exits unhealthy");
    assert.match(read(r, "data/tinkerglass/state/last_crash"), /not healthy/);
    assert.doesNotMatch(read(r, "data/tinkerglass/log/tinkerglass.log"), /start: healthy/);
  });
});
