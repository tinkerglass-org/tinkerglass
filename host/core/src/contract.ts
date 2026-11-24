// The device contract (contract/*.json), typed for TypeScript.
import device from "../../../contract/device.json" with { type: "json" };
import firmware from "../../../contract/firmware.json" with { type: "json" };

export { device, firmware };

export type FirmwareStatus = "supported" | "untested" | "unknown";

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
}

export function firmwareInfo(version: string | null): FirmwareInfo {
  const fw = firmware.firmware as Record<string, {
    status: string; adb_cmd_id: number; selinux_state: string[]; selinux_enforce_offset: number;
    boot_start?: boolean; boot_start_note?: string;
  }>;
  const e = version ? fw[version] : undefined;
  if (e)
    return {
      version, status: e.status === "supported" ? "supported" : "untested", latest: firmware.latest,
      adbCmdId: e.adb_cmd_id, selinuxState: e.selinux_state, selinuxEnforceOffset: e.selinux_enforce_offset,
      bootStart: e.boot_start === true, bootStartNote: e.boot_start_note,
    };
  // unknown firmware: every candidate address is still guarded by a signature check
  const all = [...new Set(Object.values(fw).flatMap((x) => x.selinux_state))];
  return {
    version, status: "unknown", latest: firmware.latest, adbCmdId: firmware.unknown.adb_cmd_id,
    selinuxState: all, selinuxEnforceOffset: 1, bootStart: firmware.unknown.boot_start === true,
    bootStartNote: "untested firmware",
  };
}

/** Device path of a file in a contract dir. */
export const devPath = (dir: keyof typeof device.paths, name?: string) =>
  name ? `${device.paths[dir]}/${name}` : device.paths[dir];

export const TGD = `${device.paths.current}/${device.files.tgd}`;
export const STAGE_TGD = `${device.paths.stage}/files/${device.files.tgd}`;

/** Formal version from the module build (ro.dji.build.version), when ADB is
 *  already on and no DUML handshake told us the formal version. */
export function firmwareFromBuild(build: string): string | null {
  for (const [formal, e] of Object.entries(firmware.firmware as Record<string, { build: string }>))
    if (e.build === build.trim()) return formal;
  return null;
}
