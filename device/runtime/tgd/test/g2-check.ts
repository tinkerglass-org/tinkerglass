// SPDX-License-Identifier: AGPL-3.0-or-later
// Host-only fixture. Never execute a staged program or contact the goggles.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { genHeader } from "../../../../host/cli/src/gen.ts";
import { device, firmware } from "../../../../host/core/src/contract.ts";
import type { Plan } from "../../../../host/core/src/plan.ts";

const repo = resolve(import.meta.dirname, "../../../..");

export function withCheckTree(plan: Pick<Plan, "dir" | "files" | "index" | "bootStart">,
                              run: (dir: string, check: () => { status: number | null; output: string }) => void) {
  if (plan.bootStart || /^boot_rc /m.test(plan.index) || !/^v[a-zA-Z0-9._+-]+$/.test(plan.dir))
    throw new Error("expected a manual session");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "g2-check-")));
  try {
    const header = join(root, "tg_contract.h"), bin = join(root, "check");
    writeFileSync(header, genHeader(firmware.g2.platform));
    execFileSync("cc", ["-std=gnu11", "-DTG_HOST", "-include", header, "-ffunction-sections", "-fdata-sections",
      "-Idevice/sdk", "-Idevice/runtime/common", "-Idevice/runtime/tgd", "-Idevice/core/link/gen", "-Idevice/lib/nanopb",
      "device/runtime/tgd/index.c", "device/runtime/tgd/state.c", "device/runtime/tgd/session.c",
      "device/runtime/common/tgc.c", "-x", "c", "-", "-o", bin,
      process.platform === "darwin" ? "-Wl,-dead_strip" : "-Wl,--gc-sections"],
    { cwd: repo, input: '#include "tgd.h"\nint main(void) { return cmd_check(); }\n' });
    const base = join(root, device.paths.data_root), dir = join(base, plan.dir);
    const incoming = join(base, ".incoming");
    mkdirSync(incoming, { recursive: true });
    for (const f of plan.files) {
      if (!f.path.split("/").every(p => p && p !== "." && p !== ".." && !p.includes("\\")))
        throw new Error("invalid fixture path");
      const path = join(incoming, f.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, f.data, { flag: "wx" });
      chmodSync(path, parseInt(f.entry.mode, 8));
    }
    writeFileSync(join(incoming, device.files.index), plan.index, { flag: "wx" });
    renameSync(incoming, dir);
    symlinkSync(plan.dir, join(root, device.paths.data_current));
    run(dir, () => {
      const r = spawnSync(bin, [], { env: { TG_ROOT: root }, encoding: "utf8", timeout: 5000 });
      if (r.error) throw r.error;
      return { status: r.status, output: (r.stdout + r.stderr).trim() };
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
