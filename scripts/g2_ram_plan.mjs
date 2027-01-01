// SPDX-License-Identifier: AGPL-3.0-or-later
// Run from the checkout with node --import tsx. No ADB or device operations.
import { readFileSync } from "node:fs";
import { withCheckTree } from "../device/runtime/tgd/test/g2-check.ts";
import { rehearseG2, sessionFiles } from "../host/cli/src/g2-ram.ts";

const [zip, version, snapshot, ...extra] = process.argv.slice(2);
if (!zip || !version || !snapshot || extra.length) {
  console.error("Usage: node --import tsx scripts/g2_ram_plan.mjs BUNDLE.zip FIRMWARE STORAGE.json");
  process.exitCode = 2;
} else {
  const analog = JSON.parse(readFileSync(new URL("../mods/analog/contract.json", import.meta.url), "utf8"));
  const { receiverBytes, receiverStageBytes, paths } = JSON.parse(readFileSync(snapshot, "utf8"));
  const files = await sessionFiles(readFileSync(zip), version);
  const result = await rehearseG2(files,
    { pigeon: analog.path.pigeon_stage, receiverBytes, receiverStageBytes, paths });
  withCheckTree(files.plan, (_dir, check) => {
    const native = check();
    console.log(JSON.stringify({ ...result, hostCheck: native }, null, 2));
    if (native.status !== 0 || result.storageIssues.length) process.exitCode = 1;
  });
}
