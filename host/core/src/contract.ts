// The device contract (contract/*.json), typed for TypeScript.
import device from "../../../contract/device.json" with { type: "json" };
import firmware from "../../../contract/firmware.json" with { type: "json" };

export { device, firmware };

export type FirmwareStatus = "supported" | "untested" | "unknown";

interface FirmwareEntry {
  status: string;
  build?: string;
  incremental?: string;
  boot_start?: boolean;
  boot_start_note?: string;
}

export interface FlatInstallConfig {
  vendor_prefix: string;
  loader: string;
  boot_so: string;
  boot_rc: string;
  stage_dir: string;
  data_current: string;
}

/** How a platform's session ADB is switched on through dji_blackbox when it has no WMS command and
 *  no engpc handshake (the O4 Air Unit): read-only probes gate one script that toggles the USB
 *  composition (usb.ts, airadb.ts). */
export interface AdbUnlockConfig {
  /** a regular expression for the USB product name that names the platform before any DUML */
  usb_product?: string;
  /** the unit's DUML identity beacon: sender, cmd_set/cmd_id and the ASCII prefix of its payload */
  beacon: { sender: number; cmd_set: number; cmd_id: number; prefix: string; wait_ms: number };
  probes: { label: string; command: string; required: boolean }[];
  script_path: string;
  script: string;
  /** waits: a reply, the run step (the gadget drops), the exporter's busy budget and pace */
  reply_ms: number;
  run_ms: number;
  busy_ms: number;
  busy_pace_ms: number;
}

/** How a host's server gets to run tgd in the session's domain: "permissive" switches SELinux to
 *  permissive (Goggles 3); "domain" enters init.session_domain for every tgd command instead,
 *  SELinux staying enforcing (O4 Air Unit). The flat layout needs neither (its backend). */
export type SessionAccess = "permissive" | "domain";

interface PlatformFirmware {
  name?: string;
  /** omitted where the pinned entries alone say what is supported (O4 Air Unit) */
  latest?: string | null;
  install?: string;
  install_flat?: FlatInstallConfig;
  /** no screen and no stock UI: the session runs core processes and services only */
  headless?: boolean;
  /** false: no tinkerglass USB mode on this platform (default true) */
  usb_mode?: boolean;
  /** false: no persistent install on this platform, so no boot start, rollback or uninstall either;
   *  RAM sessions only (default true) */
  persistent_install?: boolean;
  /** file names in /vendor/etc/init that the platform's stock firmware ships (names only) */
  stock_vendor_init?: string[];
  /** the init file whose stanza runs tgd boot (boot_trigger vendor_init_stanza); arming needs it */
  boot_stanza?: string;
  /** the platform's own device.json limits (zv300's UI timings, the O4's recovery ladder) */
  limits?: Record<string, number>;
  /** evdev code of the key for a stock boot, when not device.json's bypass_key */
  bypass_key_code?: number;
  /** false: tgd's read of the bypass key is not seen working here, so hosts do not offer it
   *  (default true) */
  bypass_key_read?: boolean;
  /** how hosts word the bypass where it is not the Goggles' BACK: the key's label and when to tap
   *  it, in seconds after power-on */
  bypass_key_tap?: { label: string; from_s: number; to_s: number };
  session_access?: SessionAccess;
  adb_unlock?: AdbUnlockConfig;
  selinux_state?: string[];
  adb_cmd_id: number | null;
  scan_cmd_ids?: number[];
  blackbox?: {
    sender: number;
    target: number;
    cmd_set: number;
    cmd_id: number;
    cmd_type: number;
    seq: number;
    payload_prefix: number[];
    command_prefix: string;
    max_client_bytes: number;
    adb_command: string;
    allowed_commands: string[];
  };
  firmware: Record<string, FirmwareEntry>;
}

/** A platform's dji_blackbox ADB command (Goggles N3: no WMS ADB command). */
export type BlackboxConfig = NonNullable<PlatformFirmware["blackbox"]>;

const platforms = firmware.platforms as Record<string, PlatformFirmware>;

/** Platform IDs declared in contract/firmware.json (e.g. "zv902", "zv300"). */
export const KNOWN_PLATFORMS: readonly string[] = Object.keys(platforms);

/** The platform this build targets: TG_PLATFORM when set (a build for another platform), else
 *  contract/device.json's platform. The host still detects the connected device's platform; this is
 *  the fallback and what generated C contracts and per-platform mod contract values compile for. */
export function targetPlatform(): string {
  const env = typeof process !== "undefined" ? process.env?.TG_PLATFORM : undefined;
  const id = env || device.platform;
  if (!platforms[id]) throw new Error(`unknown target platform ${JSON.stringify(id)}; known: ${KNOWN_PLATFORMS.join(", ")}`);
  return id;
}

/** "DJI Goggles 3" for "zv902"; the id itself when the contract has no name. */
export const platformName = (id: string): string => platforms[id]?.name ?? id;

const platformPatterns = KNOWN_PLATFORMS.map((id) => ({
  id,
  re: new RegExp(`(?:^|[^a-z0-9])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9])`),
}));

/** Match a known platform ID from a DUML handshake device string or Android product property
 *  (e.g. "zv300", "e3t_zv300", "e3t_zv902"). First matching candidate wins; null when none match. */
export function detectPlatform(...candidates: (string | null | undefined)[]): string | null {
  for (const raw of candidates) {
    const s = raw?.trim().toLowerCase();
    if (!s) continue;
    for (const { id, re } of platformPatterns) if (s === id || re.test(s)) return id;
  }
  return null;
}

export interface FirmwareInfo {
  platform: string;              // DJI internal platform id, e.g. "zv902", "zv300"
  version: string | null;        // formal version from the DUML handshake, e.g. "01.00.1600"
  status: FirmwareStatus;
  latest: string | null;         // newest supported formal version on this platform (null when none yet)
  adbCmdId: number | null;
  scanCmdIds: number[];
  /** dji_blackbox ADB command config when the platform has one (zv300), else null */
  blackbox: BlackboxConfig | null;
  selinuxState: string[];
  selinuxEnforceOffset: number;
  /** "versioned" = tgd swaps /vendor/tinkerglass/v<version>-<id> (zv902); "vendor_flat" = flat /vendor files on enforcing goggles (zv300) */
  installLayout: "versioned" | "vendor_flat";
  flat: FlatInstallConfig | null;
  /** whether init on this firmware reads our .rc (boot start possible) */
  bootStart: boolean;
  bootStartNote?: string;
  /** the init file that must exist before boot start is armed (contract boot_stanza, a stanza
   *  tinkerglass does not plant), else null */
  bootStanza: string | null;
  /** no screen and no stock UI (an air unit): the session runs core processes and services only */
  headless: boolean;
  /** whether the platform has the tinkerglass USB mode (contract usb_mode, default true) */
  usbMode: boolean;
  /** whether hosts offer the bypass key as a way to skip boot start (contract bypass_key_read,
   *  default true) */
  bypassKey: boolean;
  /** the key's label and when to tap it (contract bypass_key_tap), else null: the Goggles' BACK */
  bypassKeyTap: { label: string; fromS: number; toS: number } | null;
  /** whether the platform takes a persistent install (contract persistent_install, default true) */
  persistentInstall: boolean;
  /** failed boot starts in a row from which the next boot runs safe mode (no mod services), and
   *  from which boot start pauses (contract limits; safe equals max where there is no safe band) */
  bootAttemptsSafe: number;
  bootAttemptsMax: number;
  sessionAccess: SessionAccess;
  /** the dji_blackbox ADB unlock of a platform without a handshake (O4 Air Unit), else null */
  adbUnlock: AdbUnlockConfig | null;
}

/** The contract's latest, else the newest pinned entry marked supported: a platform without a
 *  latest key is decided by its pinned entries alone. */
function newestSupported(p: PlatformFirmware | undefined): string | null {
  if (!p) return null;
  if (p.latest !== undefined) return p.latest;
  const supported = Object.keys(p.firmware).filter((v) => p.firmware[v].status === "supported");
  return supported.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1) ?? null;
}

export function firmwareInfo(version: string | null, platform: string = targetPlatform()): FirmwareInfo {
  const p = platforms[platform];
  const e = version ? p?.firmware[version] : undefined;
  return {
    platform,
    version,
    status: e ? (e.status === "supported" ? "supported" : "untested") : "unknown",
    latest: newestSupported(p),
    adbCmdId: p?.adb_cmd_id ?? null,
    scanCmdIds: p?.scan_cmd_ids ?? [],
    blackbox: p?.blackbox ?? null,
    selinuxState: p?.selinux_state ?? [],
    selinuxEnforceOffset: firmware.selinux_enforce_offset,
    installLayout: p?.install === "vendor_flat" ? "vendor_flat" : "versioned",
    flat: p?.install_flat ?? null,
    bootStart: e?.boot_start === true,
    bootStartNote: e ? e.boot_start_note : "untested firmware",
    bootStanza: p?.boot_stanza ?? null,
    headless: p?.headless === true,
    usbMode: p?.usb_mode !== false,
    bypassKey: p?.bypass_key_read !== false,
    bypassKeyTap: p?.bypass_key_tap ? { label: p.bypass_key_tap.label, fromS: p.bypass_key_tap.from_s, toS: p.bypass_key_tap.to_s } : null,
    persistentInstall: p?.persistent_install !== false,
    bootAttemptsSafe: p?.limits?.boot_attempts_safe ?? device.limits.boot_attempts_safe,
    bootAttemptsMax: p?.limits?.boot_attempts_max ?? device.limits.boot_attempts_max,
    sessionAccess: p?.session_access ?? "permissive",
    adbUnlock: p?.adb_unlock ?? null,
  };
}

/** Device path of a file in a contract dir. */
export const devPath = (dir: keyof typeof device.paths, name?: string) =>
  name ? `${device.paths[dir]}/${name}` : device.paths[dir];

/** The running firmware's identity as a shell word in double quotes, as tgd_build_id has it. An install
 *  keeps it in state/build; tgd starts nothing at power-on on another one. */
export const BUILD_ID_SH = device.init.build_properties.map((p) => `$(getprop ${p})`).join("|");

/** The flat layout whose directory this is (a status' `dir`), null for a versioned install's. */
export const flatLayoutAt = (dir: string | undefined): FlatInstallConfig | null =>
  Object.values(platforms).find((p) => p.install_flat?.data_current === dir)?.install_flat ?? null;

/** The command for an interactive root shell (web terminal, `tg dev shell` without a command).
 * DJI's /system/etc/mkshrc, which every interactive mksh runs, loops on `check_secure_debug` on
 * production units ("[sec_debug_state:206] secure debug value 0x0") and waits for a debug
 * password; ENV=/dev/null gives the shell an empty rc instead, and PS1 a prompt. */
export const INTERACTIVE_SHELL = `ENV=/dev/null PS1='tg:$PWD # ' exec ${device.paths.shell} -i`;

/** Formal version from the module build (ro.dji.build.version; the control link reports it joined with
 *  ro.build.display.id as "a|b", so only the part before "|" counts), when ADB is
 *  already on and no DUML handshake told us the formal version. */
export function firmwareFromBuild(build: string, platform: string = targetPlatform()): string | null {
  const head = build.split("|")[0].trim();
  if (!head) return null;
  const fw = platforms[platform]?.firmware;
  if (!fw) return null;
  for (const [formal, e] of Object.entries(fw))
    if (e.build && e.build === head) return formal;
  return null;
}

/** Formal version from ro.build.version.incremental, used when ro.dji.build.version is not yet
 *  recorded for a platform/version in contract/firmware.json. */
export function firmwareFromIncremental(incremental: string, platform: string = targetPlatform()): string | null {
  const v = incremental.trim();
  if (!v) return null;
  const fw = platforms[platform]?.firmware;
  if (!fw) return null;
  for (const [formal, e] of Object.entries(fw))
    if (e.incremental && e.incremental === v) return formal;
  return null;
}

/** The /vendor/etc/init file names a platform ships in stock (contract stock_vendor_init); none for
 *  an unknown platform. */
export const stockVendorInit = (platform: string | null): readonly string[] =>
  (platform && platforms[platform]?.stock_vendor_init) || [];

/** The dji_blackbox ADB command config of a platform, or null when it has none. */
export function blackboxConfig(platform: string): BlackboxConfig | null {
  return platforms[platform]?.blackbox ?? null;
}

/** The platform whose adb_unlock names this USB product name (before any DUML), or null. */
export function platformFromUsbProduct(productName: string | null | undefined): string | null {
  const name = productName?.trim();
  if (!name) return null;
  for (const id of KNOWN_PLATFORMS) {
    const re = platforms[id].adb_unlock?.usb_product;
    if (re && new RegExp(re, "i").test(name)) return id;
  }
  return null;
}

/** The platforms that announce themselves with a DUML beacon instead of answering the handshake. */
export const beaconPlatforms = (): { platform: string; beacon: AdbUnlockConfig["beacon"] }[] =>
  KNOWN_PLATFORMS.flatMap((platform) => {
    const beacon = platforms[platform].adb_unlock?.beacon;
    return beacon ? [{ platform, beacon }] : [];
  });
