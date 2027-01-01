// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { test } from "node:test";
import { storageIssues, type RamInputs } from "../src/g2-ram.ts";
import { device } from "../../core/src/contract.ts";

const p = device.paths;
const pigeon = p.data_root + "/receiver-test";
function evidence(): RamInputs {
  const dirs = [p.data_root, p.config, p.data, p.state, p.log, p.run, p.run_ui, p.tmp, p.analog_dir, pigeon];
  return { pigeon, receiverBytes: 80, receiverStageBytes: 90, paths: dirs.map(path => ({
    path, fs: "tmpfs", storage: path === pigeon ? "receiver" : "app",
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
