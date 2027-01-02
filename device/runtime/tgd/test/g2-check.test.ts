// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { chmodSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostC } from "../../../../host/testing.ts";
import { device } from "../../../../host/core/src/contract.ts";
import { sha256Hex } from "../../../../host/core/src/bundle.ts";
import { withCheckTree } from "./g2-check.ts";

hostC.test("G2 check catches incomplete or corrupted programs outside the preload list", async () => {
  const viewer = "mods/analog/bin/analog_view";
  const files = await Promise.all([device.files.loader, device.files.tgd, viewer].map(async path => {
    const data = new TextEncoder().encode("test");
    const entry = { path, size: data.length, mode: "0755" as const, label: "exec" as const, sha256: await sha256Hex(data) };
    return { path, data, entry };
  }));
  const index = [`tinkerglass-index ${device.index_format}`, "version 1.0.0", "id 12345678", "sdk " + device.sdk,
    ...files.map(f => `file ${f.path} 0755 exec ${f.entry.sha256} ${f.entry.size}`),
    "preload " + device.files.loader, ""].join("\n");
  withCheckTree({ dir: "v1.0.0-12345678", index, files, bootStart: false }, (dir, check) => {
    const p = join(dir, viewer);
    assert.equal(check().status, 0);
    writeFileSync(p, "lost");
    assert.match(check().output, /hash or size mismatch: .*analog_view/);
    writeFileSync(p, "test");
    chmodSync(p, 0o644);
    assert.equal(check().status, 1);
    chmodSync(p, 0o755);
    renameSync(p, p + ".backup");
    assert.equal(check().status, 1);
    symlinkSync(p + ".backup", p);
    assert.equal(check().status, 1);
    unlinkSync(p);
    renameSync(p + ".backup", p);
    assert.equal(check().status, 0);
  });
});
