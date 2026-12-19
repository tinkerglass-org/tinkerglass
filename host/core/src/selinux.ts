// SELinux for host connections: goggles that booted stock are made permissive once, when the ADB
// connection opens (docs/safety.md, I8). `setenforce 0` is not allowed there; toolya's method
// writes the enforce byte of the kernel's selinux_state through busybox devmem.
import { device as contract, firmware, firmwareFromBuild, firmwareInfo, g2FirmwareInfoFromBuild, g2Root, platformFirmwareInfo, platformFromProduct, platformInfo, type FirmwareInfo } from "./contract.ts";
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
    `case "$V" in ${firmware.selinux_signature.join("|")}) busybox devmem $(printf 0x%X $((A+${fw.selinuxEnforceOffset}))) 8 0x00; break;; esac; done`;
}

/** The one sentence for a model this build does not support, before any device change. */
export const platformUnsupported = (fw: FirmwareInfo): string => {
  const target = platformInfo(contract.platform);
  return `${fw.platformName} (${fw.platform}) is recognized, but this build of tinkerglass has no installer or mod runtime for it yet; ` +
    `it supports ${target?.name ?? contract.platform} (${contract.platform}) only. Nothing was changed on the goggles.`;
};

/** Refuses a recognized model other than this build's target before any install or session step. */
export function requireSupportedPlatform(dev: Device): void {
  if (dev.firmware && !dev.firmware.platformSupported) throw new Error(platformUnsupported(dev.firmware));
}

/** The one sentence for goggles that stayed enforcing: the warning when they connect and the
 *  error of every operation that needs permissive. */
export const stayedEnforcing = (fw: FirmwareInfo | undefined) =>
  fw && !fw.platformSupported ? platformUnsupported(fw) :
  `SELinux stays enforcing: firmware ${fw?.version ?? "unknown"} has no known selinux_state address; ` +
  "status, logs and the shell work, installing and starting the mods don't";

/** Once per ADB connection: records the model and firmware and, on this build's target only,
 *  makes SELinux permissive until the next reboot; `dev.permissive` is false when the switch
 *  did not take or the model is not supported. Both are set only once it finished, so a
 *  transport can mark the mode unknown (`permissive` false, no `firmware`). */
export async function connected(dev: Device): Promise<void> {
  let product = "";
  try {
    const r = await dev.sh("getprop ro.product.device 2>/dev/null");
    if (r.code === 0) product = r.out.trim();
  } catch { /* an older transport or test mock: no model, keep the build's target */ }
  const model = platformFromProduct(product);
  if (!model.supported) {
    if (model.id === g2Root.platform) {
      let build = "";
      try {
        const r = await dev.sh("getprop ro.dji.build.version");
        if (r.code === 0) build = r.out.trim();
      } catch { /* still recognizable, firmware unknown */ }
      dev.firmware = g2FirmwareInfoFromBuild(build);
      // read-only: G2 SELinux is not switched in this build yet
      dev.permissive = (await selinuxMode(dev).catch(() => "unknown" as const)) === "Permissive";
    } else {
      dev.firmware = platformFirmwareInfo(model, null);
      dev.permissive = false;
    }
    return;
  }
  const fw = firmwareInfo(firmwareFromBuild((await dev.sh("getprop ro.dji.build.version")).out.trim()));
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
  requireSupportedPlatform(dev);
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
