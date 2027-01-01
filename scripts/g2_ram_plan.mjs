// SPDX-License-Identifier: AGPL-3.0-or-later
// Run from the checkout with node --import tsx. No ADB or device operations.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { withCheckTree } from "../device/runtime/tgd/test/g2-check.ts";
import { rehearseG2, sessionFiles } from "../host/cli/src/g2-ram.ts";
import { device } from "../host/core/src/contract.ts";

// Prepare a host artifact, never a live current link. Include empty runtime
// directories so an empty application volume need not borrow persistent paths.
function pack(dir, paths, output) {
  const base = dirname(dir);
  const members = [];
  for (const path of paths) {
    const name = relative(device.paths.data_root, path);
    if (!name) continue;
    if (!name.split("/").every(part => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part)))
      throw new Error("unexpected runtime directory");
    mkdirSync(join(base, name), { recursive: true });
    if (!name.includes("/")) members.push(name);
  }
  // The host fixture contains a current symlink. Only the version and
  // explicitly selected empty directories may enter the archive.
  members.push(relative(base, dir));
  const archive = execFileSync("tar", ["--format=ustar", "-cf", "-", ...members], {
    cwd: base, env: { ...process.env, COPYFILE_DISABLE: "1" }, maxBuffer: 32 * 1024 * 1024,
  });
  writeFileSync(output, archive, { flag: "wx", mode: 0o600 });
  return { bytes: archive.length, sha256: createHash("sha256").update(archive).digest("hex") };
}

const [zip, version, snapshot, option, output, ...extra] = process.argv.slice(2);
if (!zip || !version || !snapshot || extra.length || (option !== undefined && (option !== "--archive" || !output))) {
  console.error("Usage: node --import tsx scripts/g2_ram_plan.mjs BUNDLE.zip FIRMWARE STORAGE.json [--archive APP.tar]");
  process.exitCode = 2;
} else {
  const analog = JSON.parse(readFileSync(new URL("../mods/analog/contract.json", import.meta.url), "utf8"));
  const { receiverBytes, receiverStageBytes, paths } = JSON.parse(readFileSync(snapshot, "utf8"));
  const files = await sessionFiles(readFileSync(zip), version);
  const result = await rehearseG2(files,
    { pigeon: analog.path.pigeon_stage, receiverBytes, receiverStageBytes, paths });
  withCheckTree(files.plan, (dir, check) => {
    const native = check();
    const ok = native.status === 0 && !result.storageIssues.length;
    const archive = ok && output ? pack(dir, result.requiredPaths, output) : undefined;
    console.log(JSON.stringify({ ...result, hostCheck: native, archive }, null, 2));
    if (!ok) process.exitCode = 1;
  });
}
