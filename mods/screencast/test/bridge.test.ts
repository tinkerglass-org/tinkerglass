// The goggles-side bridge's session (bridge/screencast_bridge.c) with fake sources over a socketpair.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { hello } from "../web/wire.ts";
import { linuxC } from "../../../host/testing.ts";

const { after, before, test } = linuxC;

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const TMP = mkdtempSync(join(tmpdir(), "screencast-bridge-"));
const BIN = join(TMP, "bridge");
before(() => {
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-pthread", "-I", resolve(HERE, "../bridge"),
    "-I", join(ROOT, "device/lib/usbvideo"), "-I", join(ROOT, "device/sdk"), "-o", BIN, resolve(HERE, "bridge_test.c"),
    resolve(HERE, "../bridge/net.c"), resolve(HERE, "../bridge/net_ask.c")]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

test("a stale HELO, a refused request and a changed request", () => {
  assert.equal(execFileSync(BIN, { timeout: 30000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(), "screencast bridge ok");
});

test("a serving bridge moves its listeners without dropping a viewer; an explicit USB launch replaces it", { timeout: 20000 }, async () => {
  const loop = "127.0.0.1";
  const reserve = async () => {
    const s = createServer().listen(0, loop);
    await once(s, "listening");
    return s;
  };
  const [a, b] = await Promise.all([reserve(), reserve()]);
  const [first, next] = [a, b].map((s) => (s.address() as AddressInfo).port);
  const udp = createSocket("udp4");
  udp.bind(0, loop);
  await once(udp, "listening");
  const discovery = udp.address().port;
  await Promise.all([a, b, udp].map(async (s) => { const closed = once(s, "close"); s.close(); await closed; }));

  const conf = join(TMP, "screencast.conf"), network = join(TMP, "network.sh");
  mkdirSync(join(TMP, "network"));
  const save = (p: number, on: boolean) => {
    writeFileSync(conf + ".tmp", `port=${p}\ndiscovery=${Number(on)}\ndiscovery_port=${discovery}\n`);
    renameSync(conf + ".tmp", conf);
  };
  writeFileSync(network, `#!/bin/sh
case "$1" in
 status) echo configured=ap;;
 up) printf 'interface=lo\\naddress=127.0.0.1\\nlink=wifi\\nmode=ap\\nchanged=1\\npid=22\\nstart=33\\n';;
 down) echo "$2" > "$TG_RUN_DIR/released"; echo changed=1;;
esac\n`, { mode: 0o700 });
  save(first, false);
  const env = { ...process.env, TG_CONFIG_FILE: conf, TG_NETWORK_BIN: network, TG_RUN_ROOT: TMP, TG_RUN_DIR: TMP };
  const bridge = spawn(BIN, ["--serve", "toggle"], { env, stdio: "ignore" });
  const exited = once(bridge, "exit");
  const ready = join(TMP, "ready"), log = join(TMP, "bridge.log");
  const until = async (why: string, ok: () => boolean) => {
    const end = Date.now() + 5000;
    while (bridge.exitCode === null && !ok() && Date.now() < end) await pause(25);
    assert.ok(ok(), `${why}: ${existsSync(log) ? readFileSync(log, "utf8") : "no log"}`);
  };
  try {
    await until("startup", () => existsSync(ready));
    const viewer = connect(first, loop);
    const probe = createSocket("udp4");
    try {
      await once(viewer, "connect");
      viewer.write(hello(42, { format: "h264" }));
      await once(viewer, "data", { signal: AbortSignal.timeout(3000) });
      save(next, true);
      await until("new UDP listener", () => readFileSync(log, "utf8").includes(`discovery on UDP ${discovery}`));
      const reply = once(probe, "message", { signal: AbortSignal.timeout(2000) });
      probe.send("TGD?", discovery, loop);
      assert.equal(String((await reply)[0]), `TGD! ${loop} ${next}\n`);
      const fresh = connect(next, loop);
      try { await once(fresh, "connect"); } finally { fresh.destroy(); }
      const old = connect(first, loop);
      try { await assert.rejects(once(old, "connect"), { code: "ECONNREFUSED" }); } finally { old.destroy(); }
      await once(viewer, "data", { signal: AbortSignal.timeout(2000) });
      const blocker = await reserve();
      const taken = (blocker.address() as AddressInfo).port;
      save(taken, true);
      await until("taken port reported", () => readFileSync(log, "utf8").includes(`cannot listen on TCP port ${taken}`));
      const freed = once(blocker, "close");
      blocker.close();
      await freed;
      await until("freed port bound without a new save", () => readFileSync(log, "utf8").includes(`listening on ${loop} TCP ${taken}`));
      assert.equal(readFileSync(log, "utf8").split(`cannot listen on TCP port ${taken}`).length, 2, "a failure is logged once");
      await once(viewer, "data", { signal: AbortSignal.timeout(2000) });
    } finally { viewer.destroy(); probe.close(); }
    // Control launches append "usb" to the menu's "toggle". No fake USB endpoints: the new
    // bridge must attempt USB (and fail), not simply stop the old bridge and report success.
    const replacement = spawn(BIN, ["--serve", "toggle", "usb"], { env, stdio: "ignore" });
    assert.equal((await once(replacement, "exit", { signal: AbortSignal.timeout(10000) }))[0], 1);
    assert.match(readFileSync(log, "utf8"), /mode usb \(asked\)/);
    assert.equal((await exited)[0], 0);
    assert.equal(readFileSync(join(TMP, "network/released"), "utf8").trim(), "--holder=22:33");
    assert.ok(!existsSync(ready));
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
    await exited;
  }
});
