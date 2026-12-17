// The device contract (contract/*.json), typed for TypeScript.
import device from "../../../contract/device.json" with { type: "json" };
import firmware from "../../../contract/firmware.json" with { type: "json" };

export { device, firmware };

export type FirmwareStatus = "supported" | "untested" | "unknown";

interface ModelEntry {
  name: string;
  product_device: string;
  duml_device_id: string | null;
  latest: string | null;
  selinux_state: string[];
  selinux_enforce_offset: number;
  selinux_signature: string[];
  adb_cmd_id: number | null;
  scan_cmd_ids: number[];
  firmware: Record<string, { status: string; build?: string; boot_start?: boolean; boot_start_note?: string }>;
}

export type ModelId = keyof typeof firmware.models;
const models = firmware.models as Record<ModelId, ModelEntry>;
const modelIds = Object.keys(models) as ModelId[];

/** The model whose ro.product.device this is; null for goggles no entry names. */
export const modelFromProduct = (product: string): ModelId | null =>
  modelIds.find((m) => models[m].product_device === product.trim()) ?? null;

/** The model the DUML handshake's device id names; null when none does (or none is verified). */
export const modelFromDuml = (id: string | undefined): ModelId | null =>
  id ? modelIds.find((m) => models[m].duml_device_id === id) ?? null : null;

export interface FirmwareInfo {
  /** null: goggles that match no model in contract/firmware.json, so every value below is empty */
  model: ModelId | null;
  modelName: string | null;
  /** what the goggles called themselves (ro.product.device or the DUML device id), for messages */
  deviceId: string | null;
  version: string | null;        // formal version from the DUML handshake, e.g. "01.00.1600"
  status: FirmwareStatus;
  /** the model's supported firmware; null where none is */
  latest: string | null;
  /** null: no ADB command verified on the model, nothing is sent */
  adbCmdId: number | null;
  scanCmdIds: number[];
  /** empty: no address verified on the model, SELinux stays enforcing */
  selinuxState: string[];
  selinuxEnforceOffset: number;
  selinuxSignature: string[];
  /** whether init on this firmware reads our .rc (boot start possible) */
  bootStart: boolean;
  bootStartNote?: string;
}

/** The contract's values for one model and firmware. Every value is the model's own: an unknown
 *  model gets none (no kernel address, no DUML command, no boot start). */
export function firmwareInfo(model: ModelId | null, version: string | null, deviceId: string | null = null): FirmwareInfo {
  const m = model ? models[model] : undefined;
  const e = m && version ? m.firmware[version] : undefined;
  return {
    model, modelName: m?.name ?? null, deviceId, version,
    status: e ? (e.status === "supported" ? "supported" : "untested") : "unknown", latest: m?.latest ?? null,
    adbCmdId: m?.adb_cmd_id ?? null, scanCmdIds: m?.scan_cmd_ids ?? [],
    selinuxState: m?.selinux_state ?? [], selinuxEnforceOffset: m?.selinux_enforce_offset ?? 0,
    selinuxSignature: m?.selinux_signature ?? [],
    bootStart: e?.boot_start === true,
    bootStartNote: !m ? "unknown goggles model" : e ? e.boot_start_note : "untested firmware",
  };
}

/** What is supported on these goggles, for warnings: "only 01.00.1600 is supported". */
export const supportedText = (fw: FirmwareInfo): string =>
  fw.latest ? `only ${fw.latest} is supported`
    : fw.modelName ? `no firmware of ${fw.modelName} is supported yet`
    : "these goggles are not a known model";

/** Device path of a file in a contract dir. */
export const devPath = (dir: keyof typeof device.paths, name?: string) =>
  name ? `${device.paths[dir]}/${name}` : device.paths[dir];

export const TGD = `${device.paths.current}/${device.files.tgd}`;

/** The command for an interactive root shell (web terminal, `tg dev shell` without a command).
 * DJI's /system/etc/mkshrc, which every interactive mksh runs, loops on `check_secure_debug` on
 * production units ("[sec_debug_state:206] secure debug value 0x0") and waits for a debug
 * password; ENV=/dev/null gives the shell an empty rc instead, and PS1 a prompt. */
export const INTERACTIVE_SHELL = `ENV=/dev/null PS1='tg:$PWD # ' exec ${device.paths.shell} -i`;

/** Model and formal version from the module build (ro.dji.build.version; the control link reports
 *  it joined with ro.build.display.id as "a|b", so only the part before "|" counts), when ADB is
 *  already on and no DUML handshake told us the formal version. With a model, only its entries. */
export function firmwareFromBuild(build: string, model?: ModelId | null): { model: ModelId; version: string } | null {
  const b = build.split("|")[0].trim();
  for (const m of model ? [model] : modelIds)
    for (const [version, e] of Object.entries(models[m].firmware))
      if (e.build !== undefined && e.build === b) return { model: m, version };
  return null;
}
