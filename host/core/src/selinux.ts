// SELinux mode for install/dev sessions. `setenforce 0` is not allowed on the
// goggles; toolya's method writes the enforce byte of the kernel's
// selinux_state through busybox devmem, only at addresses from the firmware
// matrix and only when the word there has the expected signature. RAM only:
// a reboot returns to enforcing. Normal boots never need this.
import type { FirmwareInfo } from "./contract.ts";
import type { Device } from "./device.ts";

export type SelinuxMode = "Enforcing" | "Permissive" | "unknown";

export async function selinuxMode(dev: Device): Promise<SelinuxMode> {
  // The ADB root shell (u:r:su:s0) may not read the mode while enforcing: both
  // getenforce and the sysfs file then say "Permission denied". A permissive
  // kernel denies nothing, so a denial itself means enforcing (seen on fw 01.00.1600).
  let denied = false;
  for (let i = 0; i < 3; i++) {
    const r = await dev.sh("getenforce 2>&1 || cat /sys/fs/selinux/enforce 2>&1");
    const t = r.out.trim();
    if (/^permissive$/i.test(t) || t === "0") return "Permissive";
    if (/^enforcing$/i.test(t) || t === "1") return "Enforcing";
    if (/permission denied/i.test(t)) denied = true;
  }
  return denied ? "Enforcing" : "unknown";
}

export function devmemScript(fw: FirmwareInfo, byte: "0x00" | "0x01"): string {
  const addrs = fw.selinuxState.join(" ");
  return `for A in ${addrs}; do V=$(busybox devmem $A 32 2>/dev/null) || continue; ` +
    `case "$V" in 0x01000100|0x01000000) busybox devmem $(printf 0x%X $((A+${fw.selinuxEnforceOffset}))) 8 ${byte}; break;; esac; done`;
}

/** Make the session permissive; returns true when it had to change it. */
export async function ensurePermissive(dev: Device, fw: FirmwareInfo, log?: (s: string) => void): Promise<boolean> {
  const mode = await selinuxMode(dev);
  if (mode === "Permissive") return false;
  log?.("SELinux is enforcing; switching to permissive for this session (resets on reboot)…");
  await dev.sh(devmemScript(fw, "0x00"));
  if ((await settled(dev, "Permissive")) !== "Permissive")
    throw new Error("could not make SELinux permissive (no known selinux_state address matched this kernel build)");
  return true;
}

/** The mode after a switch. Right after it the shell's answers can get lost for a few seconds
 * (the ADB shell's writes to adbd's socket were refused under enforcing), so
 * look again before giving up. */
async function settled(dev: Device, want: SelinuxMode): Promise<SelinuxMode> {
  let mode: SelinuxMode = "unknown";
  for (let i = 0; i < 30; i++) {
    mode = await selinuxMode(dev).catch(() => "unknown" as const);
    if (mode === want) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return mode;
}

/** Back to enforcing, as after a boot. Status, logs, screenshots, key presses and session
 * starts still work from the ADB shell (our data tree is system_data_file); installs switch to
 * permissive themselves (remount, labels). */
export async function ensureEnforcing(dev: Device, fw: FirmwareInfo, log?: (s: string) => void): Promise<void> {
  if ((await selinuxMode(dev)) === "Enforcing") return;
  log?.("switching SELinux back to enforcing (as after a boot)…");
  await dev.sh(devmemScript(fw, "0x01"));
  if ((await settled(dev, "Enforcing")) !== "Enforcing") throw new Error("could not switch SELinux back to enforcing");
}

/** Seconds since boot on the goggles (for `bootDenials`). */
export async function uptime(dev: Device): Promise<number> {
  const r = await dev.sh("cat /proc/uptime");
  return parseFloat(r.out) || 0;
}

/** Denials of the boot domain since uptime `sinceS`: refused calls when the kernel is
 * enforcing, calls it would refuse at boot when it is permissive (logged with permissive=1).
 * One entry per distinct process, permission, target type, class (and ioctl). */
export async function bootDenials(dev: Device, fw: FirmwareInfo, domain: string, sinceS: number): Promise<string[]> {
  return parseDenials(await kernelLog(dev, fw, `grep 'avc: *denied' | grep 'scontext=${domain} '`), sinceS);
}

/** The kernel log through `filter`. The ADB shell may not read it under enforcing (klogctl
 * denied), so then it opens a short permissive window and restores the mode.
 * Throws when it can't be read at all: an empty answer must mean "no lines", never "no access". */
export async function kernelLog(dev: Device, fw: FirmwareInfo, filter: string): Promise<string> {
  const cmd = `dmesg >/dev/null 2>&1 || echo TG_KLOG_DENIED; dmesg 2>/dev/null | ${filter}`;
  let r = await dev.sh(cmd);
  if (!r.out.includes("TG_KLOG_DENIED")) return r.out;
  if (!(await ensurePermissive(dev, fw).catch(() => false))) throw new Error("the kernel log is not readable");
  try { r = await dev.sh(cmd); } finally { await ensureEnforcing(dev, fw); }
  if (r.out.includes("TG_KLOG_DENIED")) throw new Error("the kernel log is not readable");
  return r.out;
}

export function parseDenials(text: string, sinceS: number): string[] {
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    const t = /\[\s*(\d+\.\d+)\]/.exec(line);
    if (!t || parseFloat(t[1]) < sinceS) continue;
    const perm = /denied\s+\{([^}]*)\}/.exec(line)?.[1].trim();
    const comm = /comm="([^"]*)"/.exec(line)?.[1];
    const tctx = /tcontext=u:object_r:([a-z0-9_]+)/.exec(line)?.[1] ?? /tcontext=(\S+)/.exec(line)?.[1];
    const tclass = /tclass=(\S+)/.exec(line)?.[1];
    const ioctl = /ioctlcmd=(0x[0-9a-f]+)/.exec(line)?.[1];
    if (!perm || !comm) continue;
    seen.add(`${comm}: ${perm} ${tctx ?? "?"}:${tclass ?? "?"}${ioctl ? ` ioctl ${ioctl}` : ""}`);
  }
  return [...seen].sort();
}
