// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("G2 bench inspection stays on one transport and never enters deployment", { skip: process.platform === "win32" }, t => {
  const dir = mkdtempSync(join(tmpdir(), "g2-bench-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adb = join(dir, "adb"), calls = join(dir, "calls");
  writeFileSync(adb, `#!/bin/sh
echo "$*" >> "$CALLS"
case "$*" in
  kill-server|start-server) exit 0 ;;
  "devices -l")
    echo "List of devices attached"
    echo "mock device transport_id:37"
    if [ "$CASE" = duplicate ]; then echo "mock device transport_id:38"; fi ;;
  "-t 37 shell getprop ro.product.device")
    if [ "$CASE" = wrong ] || { [ "$CASE" = replaced ] && [ -f "$CALLS.seen" ]; }; then
      echo e3t_zv902
    else echo e3t_zv900; fi
    : >"$CALLS.seen" ;;
  "-t 37 shell getprop ro.dji.build.version")
    if [ "$CASE" = unsupported ]; then echo "10.00.81.97"; else echo "10.00.81.98"; fi ;;
  "-t 37 shell getprop init.svc.dji_glasses")
    if [ "$CASE" = stopped ]; then echo stopped; else echo running; fi ;;
  "-t 37 shell getenforce 2>&1; echo __tg_rc="*)
    case "$CASE" in
      denied) echo "getenforce: Permission denied"; echo "__tg_rc=1" ;;
      enforcing) echo Enforcing; echo "__tg_rc=0" ;;
      dropped) echo Permissive; echo "__tg_rc=0"; exit 1 ;;
      partial) echo Permissive ;;
      *) echo Permissive; echo "__tg_rc=0" ;;
    esac ;;
  *) echo UNEXPECTED >>"$CALLS"; exit 90 ;;
esac
`, { mode: 0o755 });
  const run = (scenario: string, flags = ["--check"]) => {
    writeFileSync(calls, "");
    rmSync(calls + ".seen", { force: true });
    const r = spawnSync("bash", ["scripts/g2_bench.sh", ...flags], {
      cwd: resolve(import.meta.dirname,"../../.."), timeout: 5000, encoding: "utf8",
      env: { PATH: process.env.PATH, ADB: adb, CALLS: calls, CASE: scenario, HOME: dir },
    });
    const log = readFileSync(calls, "utf8");
    assert.doesNotMatch(log, /UNEXPECTED/);
    return { ...r, log };
  };
  const good = run("ready");
  assert.equal(good.status, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).readOnly, true);
  assert.equal(good.log.match(/ro.product.device/g)?.length, 2);
  for (const scenario of ["denied", "enforcing", "dropped", "partial", "wrong", "unsupported", "replaced", "stopped", "duplicate"]) {
    const r = run(scenario);
    assert.equal(r.status, scenario === "duplicate" ? 2 : 1, scenario + r.stderr);
    if (scenario === "denied") assert.equal(JSON.parse(r.stdout).query, "denied");
    if (["wrong", "unsupported", "duplicate"].includes(scenario)) assert.doesNotMatch(r.log, /getenforce/);
  }
  for (const flags of [["--check","--stage-pigeon"],["--stage-pigeon","--check"]]) {
    const r = run("ready", flags);
    assert.equal(r.status, 2);
    assert.equal(r.log, "");
  }
});
