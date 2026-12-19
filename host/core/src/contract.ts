// The device contract (contract/*.json), typed for TypeScript.
import device from "../../../contract/device.json" with { type: "json" };
import firmware from "../../../contract/firmware.json" with { type: "json" };

export { device, firmware };

export type FirmwareStatus = "supported" | "untested" | "unknown";

export interface G2RootInfo {
  platform: string;
  name: string;
  product: string;
  marker: string;
  duml: {
    sender: number;
    version_target: number;
    wireless_target: number;
    version_cmd: [number, number];
    get_ssid: [number, number];
    set_ssid: [number, number];
    minor_offset: number;
    root_build: number;
    max_name: number;
    ignore: [number, number][];
  };
  builds: Record<string, { version: string; build: string; root: boolean }>;
  android_builds: Record<string, string>;
  steps: { name: string; pause_ms: number }[];
  restore_pause_ms: number;
  window_ms: number;
  probe_ms: number;
}

/** Goggles 2 root-ADB procedure in stock USB mode (contract/firmware.json g2). */
export const g2Root = (firmware as unknown as { g2: G2RootInfo }).g2;

export interface PlatformInfo {
  id: string;
  name: string;
  product: string;
  /** whether this build's runtime and installer target this model (device.json platform) */
  supported: boolean;
}

type PlatformEntry = { name: string; product: string };
const platformEntries = device.platforms as Record<string, PlatformEntry>;

/** A model named by its DJI platform id, or null when the contract does not know it. */
export function platformInfo(id: string): PlatformInfo | null {
  const entry = platformEntries[id];
  return entry ? { id, name: entry.name, product: entry.product, supported: id === device.platform } : null;
}

/** The goggles' model from ro.product.device. An empty value keeps this build's target (older
 *  transports and mocks may not report it); any other value is never assumed to be the target. */
export function platformFromProduct(product: string): PlatformInfo {
  const raw = product.trim();
  const key = raw.toLowerCase();
  if (!key) return platformInfo(device.platform)!;
  for (const [id, entry] of Object.entries(platformEntries))
    if (entry.product.toLowerCase() === key) return platformInfo(id)!;
  return { id: raw, name: "Unknown goggles", product: raw, supported: false };
}

export interface FirmwareInfo {
  version: string | null;        // formal version from the DUML handshake, e.g. "01.00.1600"
  status: FirmwareStatus;
  latest: string;
  adbCmdId: number;
  selinuxState: string[];
  selinuxEnforceOffset: number;
  /** whether init on this firmware reads our .rc (boot start possible) */
  bootStart: boolean;
  bootStartNote?: string;
  /** model reported by the goggles (ro.product.device); device.json's platform when not reported */
  platform: string;
  platformName: string;
  /** whether this build can install and run its runtime on that model */
  platformSupported: boolean;
}

export function firmwareInfo(version: string | null): FirmwareInfo {
  const fw = firmware.firmware as Record<string, { status: string; boot_start?: boolean; boot_start_note?: string }>;
  const e = version ? fw[version] : undefined;
  const model = platformInfo(device.platform)!;
  // the kernel and DUML values are one set for every firmware
  return {
    version, status: e ? (e.status === "supported" ? "supported" : "untested") : "unknown", latest: firmware.latest,
    adbCmdId: firmware.adb_cmd_id, selinuxState: firmware.selinux_state, selinuxEnforceOffset: firmware.selinux_enforce_offset,
    bootStart: e?.boot_start === true, bootStartNote: e ? e.boot_start_note : "untested firmware",
    platform: model.id, platformName: model.name, platformSupported: true,
  };
}

/** Firmware info for another model: recognizable over ADB, but none of this build's G3 runtime
 *  or firmware addresses apply to it. */
export function platformFirmwareInfo(model: PlatformInfo, version: string | null): FirmwareInfo {
  if (model.supported) return firmwareInfo(version);
  return {
    version, status: "unknown", latest: firmware.latest,
    adbCmdId: firmware.adb_cmd_id, selinuxState: [], selinuxEnforceOffset: firmware.selinux_enforce_offset,
    bootStart: false, bootStartNote: `${model.name} has no tinkerglass runtime in this build`,
    platform: model.id, platformName: model.name, platformSupported: false,
  };
}

/** Firmware info for Goggles 2's stock-mode root procedure, from its DUML build field. */
export function g2FirmwareInfo(build: number | null): FirmwareInfo {
  const model = platformFromProduct(g2Root.product);
  const entry = build === null ? undefined : g2Root.builds[String(build)];
  return {
    ...platformFirmwareInfo(model, entry?.version ?? null),
    status: entry ? "untested" : "unknown",
    latest: g2Root.builds[String(g2Root.duml.root_build)]?.version ?? "unknown",
    bootStartNote: entry?.root
      ? `${model.name} root ADB is prepared through ${g2Root.marker}; it needs a power-cycle`
      : `${model.name} has no tinkerglass runtime in this build`,
  };
}

/** Firmware info for a rooted Goggles 2 from ro.dji.build.version. */
export function g2FirmwareInfoFromBuild(build: string): FirmwareInfo {
  const head = build.split("|")[0].trim();
  const version = head ? g2Root.android_builds[head] ?? null : null;
  return {
    ...g2FirmwareInfo(null),
    version,
    status: version ? "untested" : "unknown",
  };
}

/** Device path of a file in a contract dir. */
export const devPath = (dir: keyof typeof device.paths, name?: string) =>
  name ? `${device.paths[dir]}/${name}` : device.paths[dir];

export const TGD = `${device.paths.current}/${device.files.tgd}`;

/** The command for an interactive root shell (web terminal, `tg dev shell` without a command).
 * DJI's /system/etc/mkshrc, which every interactive mksh runs, loops on `check_secure_debug` on
 * production units ("[sec_debug_state:206] secure debug value 0x0") and waits for a debug
 * password; ENV=/dev/null gives the shell an empty rc instead, and PS1 a prompt. */
export const INTERACTIVE_SHELL = `ENV=/dev/null PS1='tg:$PWD # ' exec ${device.paths.shell} -i`;

/** Formal version from the module build (ro.dji.build.version; the control link reports it joined with
 *  ro.build.display.id as "a|b", so only the part before "|" counts), when ADB is
 *  already on and no DUML handshake told us the formal version. */
export function firmwareFromBuild(build: string): string | null {
  for (const [formal, e] of Object.entries(firmware.firmware as Record<string, { build?: string }>))
    if (e.build === build.split("|")[0].trim()) return formal;
  return null;
}
