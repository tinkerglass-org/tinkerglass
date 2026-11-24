import { createHash } from "node:crypto";
// A fake goggle for host tests: shell commands run locally with device paths
// mapped into a temp root, tgd is the host build. Good enough to run the real
// install flow (stage, commit, start, health, finalize, rollback).
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Device, ShellResult } from "../src/device.ts";
import { fakeEnv } from "../../../device/runtime/tgd/test/hostbuild.ts";

export class FakeGoggles implements Device {
  readonly label = "fake";
  readonly commands: string[] = [];
  /** the kernel's SELinux mode; a booted device is enforcing, the devmem switch changes it */
  selinux: "Enforcing" | "Permissive" = "Enforcing";
  /** the mode at each `runcon` (the switch into the boot domain is denied under enforcing) */
  readonly runconModes: string[] = [];
  /** the mode at each kernel-log read */
  readonly klogReads: string[] = [];
  constructor(readonly root: string) {}

  /** /vendor/x, /data/x, /system/x → <root>/vendor/x … (not /proc, /sys, /dev). */
  map(cmd: string): string {
    return cmd.replace(/(^|[\s'"=(;])\/(vendor|data|system)(?=[/\s'";)]|$)/g, `$1${this.root}/$2`);
  }

  async sh(cmd: string): Promise<ShellResult> {
    this.commands.push(cmd);
    if (/(^|\s)runcon /.test(cmd)) this.runconModes.push(this.selinux);
    if (/^getenforce/.test(cmd)) return { out: `${this.selinux}\n`, code: 0 };
    // the goggles' kernel log: refused to the shell under enforcing; the fake kernel logged no denials
    if (/dmesg/.test(cmd)) {
      this.klogReads.push(this.selinux);
      return this.selinux === "Enforcing" ? { out: "TG_KLOG_DENIED\n", code: 0 } : { out: "", code: 0 };
    }
    if (/busybox devmem/.test(cmd)) {
      this.selinux = / 8 0x01;/.test(cmd) ? "Enforcing" : "Permissive";
      return { out: "", code: 0 };
    }
    if (/^getprop ro\.dji\.build\.version/.test(cmd)) return { out: "10.00.67.17\n", code: 0 };
    if (/^setprop /.test(cmd)) return { out: "", code: 0 };
    // the running tgd is the host build: report what the goggles would, the installed tgd
    if (/^sha256sum \/proc\/\d+\/exe/.test(cmd)) {
      const f = `${this.root}/vendor/tinkerglass/current/bin/tgd`;
      return existsSync(f) ? { out: `${createHash("sha256").update(readFileSync(f)).digest("hex")}  /proc/x/exe\n`, code: 0 } : { out: "", code: 1 };
    }
    // /vendor remounts (natartos removal) are simulated; tgd has its own (TG_HOST)
    if (/^mount -o remount,r[ow] \/vendor$/.test(cmd)) return { out: "", code: 0 };
    if (cmd === "grep ' /vendor ' /proc/mounts") return { out: "/dev/block/x /vendor ext4 ro,seclabel 0 0\n", code: 0 };
    const r = spawnSync("sh", ["-c", this.map(cmd)], { env: fakeEnv(this.root), encoding: "utf8", timeout: 30000 });
    return { out: (r.stdout ?? "") + (r.stderr ?? ""), code: r.status ?? -1 };
  }

  async push(path: string, data: Uint8Array, mode = 0o644): Promise<void> {
    const p = this.root + path;
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
    chmodSync(p, mode);
  }

  async pull(path: string): Promise<Uint8Array> {
    return new Uint8Array(readFileSync(this.root + path));
  }
}
