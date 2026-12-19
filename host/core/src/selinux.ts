// SELinux for host connections: goggles that booted stock are made permissive once, when the ADB
// connection opens (docs/safety.md, I8). `setenforce 0` is not allowed there; toolya's method
// writes the enforce byte of the kernel's selinux_state through busybox devmem.
import {
  DEFAULT_PLATFORM, device, firmware, firmwareFromBuild, firmwareInfo, normalizeFormalVersion,
  platformFromBuild, platformFromProduct, platformInfo, type FirmwareInfo,
} from "./contract.ts";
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

export function devmemScript(fw: FirmwareInfo): string {
  const addrs = fw.selinuxState.join(" ");
  return `for A in ${addrs}; do V=$(busybox devmem $A 32 2>/dev/null) || continue; ` +
    `case "$V" in ${firmware.selinux_signature.join("|")}) ` +
    `E=$(printf 0x%X $((A+${fw.selinuxEnforceOffset}))); busybox devmem $E 8 0x00; sleep 1; busybox devmem $E 8 0x00; break;; esac; done`;
}

export const RUNCON = "runcon";

/** One pass over the known selinux_state words, zeroing the enforce byte where the signature
 *  matches; no settle wait. On "domain" platforms this only opens a window for runcon: the
 *  byte drives getenforce but not the AVC's view everywhere, and the kernel re-sets it at
 *  random times (dirty cache-line writeback; verified on za530 build 29696). */
export function enforceZeroOnce(fw: FirmwareInfo): string {
  const addrs = fw.selinuxState.join(" ");
  return `for A in ${addrs}; do V=$(busybox devmem $A 32 2>/dev/null) || continue; ` +
    `case "$V" in ${firmware.selinux_signature.join("|")}) busybox devmem $(printf 0x%X $((A+${fw.selinuxEnforceOffset}))) 8 0x00; break;; esac; done`;
}

/** Prefix that probes the session-domain switch on "domain" platforms ("" elsewhere): flip the
 *  enforce byte and retry when the switch is refused. Callers append the runcon'd command,
 *  run exactly once. The domain's powers (remount /vendor, setprop, exec from /vendor) come
 *  from the stock policy, not the byte. */
export function domainPrefix(fw: FirmwareInfo | undefined): string {
  if (platformInfo(fw?.platform).selinux !== "domain") return "";
  const dom = device.init.session_domain;
  const flip = fw ? enforceZeroOnce(fw) : ":";
  return `for __i in 1 2 3; do ${RUNCON} ${dom} /system/bin/true 2>/dev/null && break; ${flip}; sleep 1; done && `;
}

/** The session domain answers a runcon probe (za530's "can do privileged work" check). */
async function domainReachable(dev: Device, fw: FirmwareInfo): Promise<boolean> {
  const dom = device.init.session_domain;
  if ((await dev.sh(`${RUNCON} ${dom} /system/bin/true`)).code === 0) return true;
  for (let i = 0; i < 5; i++) {
    await dev.sh(enforceZeroOnce(fw));
    if ((await dev.sh(`${RUNCON} ${dom} /system/bin/true`)).code === 0) return true;
  }
  return false;
}

/** The one sentence for devices whose privileged path failed: the warning when they connect
 *  and the error of every operation that needs it. */
export const stayedEnforcing = (fw: FirmwareInfo | undefined) =>
  fw && platformInfo(fw.platform).selinux === "domain"
    ? `cannot enter the session domain (${device.init.session_domain}): status, logs and the shell work, installing and starting the mods don't`
    : `SELinux stays enforcing: firmware ${fw?.version ?? "unknown"} has no known selinux_state address; ` +
      "status, logs and the shell work, installing and starting the mods don't";

/** Once per ADB connection: records the firmware and secures the privileged path until the next
 *  reboot (permissive switch, or the session domain on "domain" platforms); `dev.permissive`
 *  is false when that did not take. Both are set only once it finished, so a transport can mark
 *  the mode unknown (`permissive` false, no `firmware`). */
export async function connected(dev: Device): Promise<void> {
  const build = (await dev.sh("getprop ro.dji.build.version")).out.trim();
  const product = (await dev.sh("getprop ro.product.device")).out.trim();
  const platform = platformFromProduct(product) ?? platformFromBuild(build) ?? DEFAULT_PLATFORM;
  let version = firmwareFromBuild(build, platform);
  if (!version) {
    const ext = (await dev.sh("getprop dji.prop.external_version")).out.trim();
    version = normalizeFormalVersion(ext);
  }
  const fw = firmwareInfo(version, platform);
  if (platformInfo(platform).selinux === "domain") {
    dev.firmware = fw;
    dev.permissive = await domainReachable(dev, fw);
    return;
  }
  let permissive = (await selinuxMode(dev)) === "Permissive";
  if (!permissive) {
    await dev.sh(devmemScript(fw));
    permissive = (await settled(dev, "Permissive")) === "Permissive";
  }
  dev.firmware = fw;
  dev.permissive = permissive;
}

/** Refuses on goggles that stayed enforcing (`su` may not `runcon` into the session's domain,
 *  remount /vendor or write /cache), and while the mode is unknown. */
export function requirePermissive(dev: Device): void {
  if (dev.permissive !== false) return;
  throw new Error(dev.firmware ? stayedEnforcing(dev.firmware)
    : "the SELinux mode is not known: the ADB connection did not finish opening; reconnect");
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
