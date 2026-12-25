// SELinux for host connections: goggles that booted stock are made permissive by the host's own
// server (core.link --socket) before it serves, through the kernel's enforce byte (docs/safety.md,
// I8); it refuses to serve when that does not take. The Goggles N3 stay enforcing, and their server
// serves that way. Goggles 2 uses a build-scoped 32-bit kernel word (`busybox devmem`) that is only
// written 1 -> 0 on a verified build; other G2 builds stay read-only. Here: the firmware a
// connection records, the G2 switch helpers, and the refusals hosts show (once, without retrying:
// a retry cannot change it).
import {
  detectPlatform, firmwareFromBuild, firmwareFromIncremental, firmwareInfo, g2FirmwareInfoFromBuild,
  g2Root, platformName, targetPlatform, type FirmwareInfo,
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

/** Goggles 2: write the 32-bit selinux_enforcing word only after reading the expected
 *  enforcing value on a build the contract knows; any other value or build is left alone. */
export function g2DevmemScript(cfg: { address: string; width: number; enforce: number; permissive: number }): string {
  if (!/^0x[0-9a-f]+$/i.test(cfg.address) || cfg.width !== 32
      || !Number.isInteger(cfg.enforce) || !Number.isInteger(cfg.permissive))
    throw new Error(`bad Goggles 2 SELinux switch in the contract: ${cfg.address}/${cfg.width}`);
  return `B=busybox; command -v "$B" >/dev/null 2>&1 || B=/sbin/busybox; ` +
    `V=$($B devmem ${cfg.address} 32 2>/dev/null) || exit 1; ` +
    `N=$(($V)) 2>/dev/null || exit 2; [ "$N" -eq ${cfg.enforce} ] || exit 2; ` +
    `$B devmem ${cfg.address} 32 ${cfg.permissive}`;
}

export async function g2SelinuxSwitch(dev: Device, fw: FirmwareInfo): Promise<SelinuxMode> {
  if (fw.platform !== g2Root.platform) return "unknown";
  if ((await selinuxMode(dev).catch(() => "unknown" as const)) === "Permissive") return "Permissive";
  const cfg = fw.build ? g2Root.selinux.builds[fw.build] : undefined;
  if (!cfg) return "unknown";
  const r = await dev.sh(g2DevmemScript(cfg));
  // Exit 1 (read failed) or 2 (not the expected enforcing value) means the script stopped before
  // writing: look at the mode, do not wait for a switch that did not happen. Any other result
  // (0, or a lost answer) may have switched: allow the shell to settle before reading back.
  if (r.code === 1 || r.code === 2) return selinuxMode(dev).catch(() => "unknown" as const);
  return settled(dev, "Permissive");
}

/** On a verified Goggles 2 build, try to make SELinux permissive before the host's server starts.
 *  Returns true only when it is permissive afterwards; Goggles 3/N3 are not touched at all. */
export async function prepareG2Selinux(dev: Device, fw: FirmwareInfo | null | undefined): Promise<boolean> {
  if (!fw || fw.platform !== g2Root.platform || !fw.platformSupported) return false;
  try {
    return (await g2SelinuxSwitch(dev, fw)) === "Permissive";
  } catch {
    return false;
  }
}

/** The one sentence for a model or build this build does not support, before any device change. */
export const platformUnsupported = (fw: FirmwareInfo | null | undefined): string => {
  if (!fw || !fw.platform)
    return "the goggles' model could not be read; this build cannot identify a supported runtime; nothing was changed on the goggles.";
  if (fw.platform === g2Root.platform)
    return fw.build
      ? `${platformName(fw.platform)} build ${fw.build} has no verified data-only runtime or SELinux switch in this build; ` +
        `nothing was changed on the goggles.`
      : `${platformName(fw.platform)} has no verified data-only runtime build in this build; nothing was changed on the goggles.`;
  const target = targetPlatform();
  return `${platformName(fw.platform)} (${fw.platform}) is recognized, but this build of tinkerglass has no installer or mod runtime for it yet; ` +
    `it supports ${platformName(target)} (${target}) only. Nothing was changed on the goggles.`;
};

/** Refuses a recognized model or build other than what this build supports before any device change. */
export function requireSupportedPlatform(fw: FirmwareInfo | null | undefined): void {
  if (!fw?.platformSupported) throw new Error(platformUnsupported(fw));
}

/** Why goggles that stayed enforcing are refused: everything of ours needs permissive (the
 *  server may not run tgd in the session's domain, remount /vendor, write /cache or reach our tree). */
export const stayedEnforcing = (fw: FirmwareInfo | undefined) =>
  fw && !fw.platformSupported ? platformUnsupported(fw) :
  fw?.platform === g2Root.platform
    ? `SELinux stays enforcing: Goggles 2 build ${fw.build ?? "unknown"} has no verified SELinux switch; ` +
      "status, logs and the shell work, installing and starting the mods don't"
    : `SELinux stays enforcing: ${fw && fw.platform !== targetPlatform() ? `${platformName(fw.platform)} ` : ""}firmware ${fw?.version ?? "unknown"} has no known selinux_state address, ` +
      "so tinkerglass cannot switch it to permissive and does not work with these goggles. " +
      (fw?.status === "supported" ? "Restart the goggles and connect again."
        : `It is tested on firmware ${fw?.latest ?? "?"}: update the goggles to it with DJI Fly, or wait for a tinkerglass that knows this firmware.`);

/** The host's server refused to serve: SELinux stayed enforcing (it said `enforcing`, exit 3). */
export class StaysEnforcing extends Error {
  constructor(fw: FirmwareInfo | undefined) { super(stayedEnforcing(fw)); this.name = "StaysEnforcing"; }
}

/** The goggles' platform from their Android product properties. The hint, from the last DUML handshake,
 *  counts only when they say nothing: with two goggles it can be about the other ones. */
export async function detectDevicePlatform(dev: Device, hint?: string | null): Promise<string> {
  const fromDevice = detectPlatform((await dev.sh("getprop ro.product.device")).out);
  if (fromDevice) return fromDevice;
  const fromName = detectPlatform((await dev.sh("getprop ro.product.name")).out);
  return fromName ?? detectPlatform(hint) ?? targetPlatform();
}

/** Once per ADB connection: records the firmware. `firmware` is set only once it finished, so a
 *  transport can mark a connection that is not set up yet (no `firmware`). */
export async function connected(dev: Device, platformHint?: string | null): Promise<void> {
  const platform = await detectDevicePlatform(dev, platformHint);
  if (platform === g2Root.platform) {
    const build = (await dev.sh("getprop ro.dji.build.version")).out.trim();
    dev.firmware = g2FirmwareInfoFromBuild(build);
    return;
  }
  const version = firmwareFromBuild((await dev.sh("getprop ro.dji.build.version")).out.trim(), platform)
    ?? firmwareFromIncremental((await dev.sh("getprop ro.build.version.incremental")).out.trim(), platform);
  dev.firmware = firmwareInfo(version, platform);
}

/** These goggles install and run the mods under enforcing (the Goggles N3, contract/firmware.json
 *  install: vendor_flat). */
export const installsEnforcing = (fw: FirmwareInfo | null | undefined): boolean =>
  fw?.installLayout === "vendor_flat" && fw.flat !== null;

/** The mode after a switch. Right after it the shell's answers can get lost for a few seconds
 *  (the ADB shell's writes to adbd's socket were refused under enforcing), so look again before
 *  giving up. */
async function settled(dev: Device, want: SelinuxMode): Promise<SelinuxMode> {
  let mode: SelinuxMode = "unknown";
  for (let i = 0; i < 30; i++) {
    mode = await selinuxMode(dev).catch(() => "unknown" as const);
    if (mode === want) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return mode;
}
