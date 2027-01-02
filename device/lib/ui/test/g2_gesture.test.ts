// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ccSanitized, hostC } from "../../../../host/testing.ts";

hostC.test("G2 swipes and two-finger Back emit one event even with split releases", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "g2-gesture-"));
  try {
    const bin = join(tmp, "gesture");
    ccSanitized(bin, join(dir, "g2_gesture_test.c"), ["-std=gnu11", "-Wall", "-Wextra", "-Werror", "-I", join(dir, "../../../sdk")]);
    execFileSync(bin);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
