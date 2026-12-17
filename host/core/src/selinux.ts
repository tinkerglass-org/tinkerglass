// SELinux for host connections: goggles that booted stock are made permissive once, when the ADB
// connection opens (docs/safety.md, I8). `setenforce 0` is not allowed there; toolya's method
// writes the enforce byte of the kernel's selinux_state through busybox devmem.
import { device, firmwareFromBuild, firmwareInfo, modelFromProduct, type FirmwareInfo } from "./contract.ts";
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

/** The switch: the model's addresses only, and only where the word has a known signature. */
export function devmemScript(fw: FirmwareInfo): string {
  if (!fw.selinuxState.length || !fw.selinuxSignature.length)
    throw new Error(`no selinux_state address is verified on ${fw.modelName ?? "these goggles"}`);
  const addrs = fw.selinuxState.join(" ");
  return `for A in ${addrs}; do V=$(busybox devmem $A 32 2>/dev/null) || continue; ` +
    `case "$V" in ${fw.selinuxSignature.join("|")}) busybox devmem $(printf 0x%X $((A+${fw.selinuxEnforceOffset}))) 8 0x00; break;; esac; done`;
}

const ENFORCING_LIMITS = "status, logs and the shell work, installing and starting the mods don't";

/** The one sentence for goggles that stayed enforcing: the warning when they connect and the
 *  error of every operation that needs permissive. */
export const stayedEnforcing = (fw: FirmwareInfo | undefined) =>
  !fw || fw.selinuxState.length
    ? `SELinux stays enforcing: firmware ${fw?.version ?? "unknown"} has no known selinux_state address; ${ENFORCING_LIMITS}`
    : fw.model
      ? `SELinux stays enforcing: no selinux_state address is verified on ${fw.modelName}; ${ENFORCING_LIMITS}`
      : `SELinux stays enforcing: these goggles (${fw.deviceId || "no ro.product.device"}) are not a known model; ${ENFORCING_LIMITS}`;

/** Once per ADB connection: records the model and firmware and makes SELinux permissive until the
 *  next reboot, with the model's own addresses only (none on an unknown model: nothing is written);
 *  `dev.permissive` is false when the switch did not take. Both are set only once it finished, so
 *  a transport can mark the mode unknown (`permissive` false, no `firmware`). */
export async function connected(dev: Device): Promise<void> {
  const product = (await dev.sh(`getprop ${device.init.model_property}`)).out.trim();
  const model = modelFromProduct(product);
  const build = (await dev.sh("getprop ro.dji.build.version")).out.trim();
  const fw = firmwareInfo(model, model ? firmwareFromBuild(build, model)?.version ?? null : null, product || null);
  let permissive = (await selinuxMode(dev)) === "Permissive";
  if (!permissive && fw.selinuxState.length && fw.selinuxSignature.length) {
    await dev.sh(devmemScript(fw));
    permissive = (await settled(dev, "Permissive")) === "Permissive";
  }
  dev.firmware = fw;
  dev.permissive = permissive;
}

/** Why operations that need permissive are refused, in one sentence; null when they are not:
 *  goggles of no known model (even when permissive, docs/safety.md I13), goggles that stayed
 *  enforcing (`su` may not `runcon` into the session's domain, remount /vendor or write /cache),
 *  and a mode that is not known. */
export function refusal(dev: Device): string | null {
  if (dev.firmware && dev.firmware.model === null)
    return `these goggles (${dev.firmware.deviceId || "no ro.product.device"}) are not a known model; ${ENFORCING_LIMITS}`;
  if (dev.permissive !== false) return null;
  return dev.firmware ? stayedEnforcing(dev.firmware)
    : "the SELinux mode is not known: the ADB connection did not finish opening; reconnect";
}

export function requirePermissive(dev: Device): void {
  const why = refusal(dev);
  if (why !== null) throw new Error(why);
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
