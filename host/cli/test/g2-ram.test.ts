// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { test } from "node:test";
import { runtimePaths, storageIssues, type RamInputs } from "../src/g2-ram.ts";
import { device } from "../../core/src/contract.ts";

const p = device.paths;
const pigeon = p.data_root + "/receiver-test";
function evidence(): RamInputs {
  const dirs = [p.data_root, p.config, p.data, p.state, p.log, p.run, p.run_ui, p.tmp, p.analog_dir, pigeon];
  return { pigeon, receiverBytes: 80, receiverStageBytes: 90, paths: dirs.map(path => ({
    path, mount: path === pigeon ? pigeon : p.data_root, fs: "tmpfs", storage: path === pigeon ? "receiver" : "app",
    writable: true, executable: true, available: 100,
  })) };
}

test("RAM estimates count the viewer and Pigeon against the right filesystems", () => {
  const input = evidence();
  assert.deepEqual(storageIssues(25, input), []);
  input.paths.at(-1)!.storage = "app";
  assert.match(storageIssues(25, input).join(), /115 staging bytes/);
  assert.throws(() => storageIssues(25, { ...input, receiverBytes: 0 }), /payload size/);
  assert.throws(() => storageIssues(25, { ...input, receiverStageBytes: 80 }), /overhead/);
  assert.throws(() => storageIssues(25, { ...input, pigeon: p.data_root + "/../wrong" }), /stage path/);
});

test("RAM estimates reject partial, conflicting and persistent observations", () => {
  const input = evidence();
  const log = input.paths.find(r => r.path === p.log)!;
  log.fs = "ext4";
  const app = input.paths[0];
  app.executable = false;
  input.paths.at(-1)!.writable = false;
  input.paths = input.paths.filter(r => r.path !== p.run).concat(input.paths[1]);
  const problems = storageIssues(25, input).join("\n");
  for (const dir of [p.log, p.run, p.data_root, p.config, pigeon]) assert.ok(problems.includes(dir + ":"), dir);
  assert.match(problems, /execution unconfirmed/);
  assert.match(problems, /ambiguous/);
});

test("a large shared volume cannot satisfy the receiver mount contract", () => {
  const input = evidence();
  const radio = input.paths.at(-1)!;
  radio.mount = p.data_root;
  radio.available = 500;
  assert.match(storageIssues(25, input).join(), /dedicated receiver/);
  radio.mount = pigeon;
  input.paths[1].mount = input.paths[1].path;
  assert.match(storageIssues(25, input).join(), /outside the dedicated Tinker/);
});

test("include per-module data and run directories and selected shared directories", () => {
  const ids = ["core.hub", "analog"];
  const input = evidence();
  const paths = runtimePaths(pigeon, ids);
  for (const dir of [p.data, p.run]) {
    for (const mod of ["hub", "analog"]) assert.ok(paths.includes(dir + "/" + mod));
  }
  assert.ok(!paths.includes(p.run + "/network/mdns.d"));
  assert.ok(runtimePaths(pigeon, ["core.network"]).includes(p.run + "/network/mdns.d"));
  assert.match(storageIssues(25, input, ids).join(), /run\/analog: missing/);
  input.paths = paths.map(path => ({ ...input.paths[path === pigeon ? input.paths.length - 1 : 0], path }));
  assert.deepEqual(storageIssues(25, input, ids), []);
  input.paths.find(r => r.path === p.run + "/analog")!.fs = "ext4";
  assert.match(storageIssues(25, input, ids).join(), /run\/analog: writable tmpfs/);
});
