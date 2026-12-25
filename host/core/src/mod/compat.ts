// Mod compatibility framework. Checks a mod (checkout, manifest or built release archive)
// against a target profile: the manifest's platform/SDK contract, source-level constraints
// (hard-coded device paths, SELinux/kernel-memory access, vendor writes, data-tree exec,
// USB mode, G3-only symbols, Goggles 2 runtime/input/UI assumptions) and the built ELF
// artifacts (arch, dependencies, exports, SDK).
//
// Rules are small objects with a stable id, a severity and a check(ctx); COMPAT_RULES is the
// catalogue and new target rules can be added there. Everything is static: no device, NDK or
// adb is needed. Node-only (fs); the browser-safe ELF reader lives in elf.ts.
import { globSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { lte, major, satisfies, valid } from "semver";
import { device, firmware, firmwareInfo, platformName, type FlatInstallConfig } from "../contract.ts";
import { inspectElf, ALLOWED_NEEDED, EM_AARCH64, ET_DYN, type ElfInfo } from "./elf.ts";
import { preloadPath, modRoot, supportsFirmware, validateManifest, type Manifest } from "./manifest.ts";
import { readModRelease } from "./release.ts";

export type CompatTarget = "n3" | "g2" | "g3";

export interface CompatProfile {
  target: CompatTarget;
  name: string;
  /** DJI platform ID, e.g. zv300 (N3), zv900 (Goggles 2) or zv902 (G3). */
  platform: string;
  /** Formal firmware version, e.g. 01.00.0900. */
  firmware: string;
  /** Bundle/app SDK version the mod is selected and built for. */
  sdk: string;
  /** SELinux stays enforcing on this target (no permissive switch, no /dev/mem). */
  enforcing: boolean;
  /** N3 flat layout: flat /vendor/tg_* files and data under /data/tinkerglass/current. */
  flatVendor: boolean;
  /** Install layout: versioned /vendor tree (G3), flat N3 vendor files, or G2 data-only tree. */
  installLayout: "versioned" | "vendor_flat" | "data";
  /** Where the current version's files live (vendor current symlink on G3, data current symlink on G2/N3). */
  currentDir: string;
  /** RAM try (tg dev push) is available on this target. */
  ram: boolean;
  /** The tinkerglass USB mode is available on this target. */
  usbMode: boolean;
  bootStart: boolean;
  vendorRoot: string;
  dataRoot: string;
}

interface PlatformFirmwareContract {
  latest: string | null;
  install?: string;
  install_flat?: FlatInstallConfig;
  firmware: Record<string, unknown>;
}

const platforms = firmware.platforms as Record<string, PlatformFirmwareContract>;
const n3Platform = Object.keys(platforms).find((id) => platforms[id].install_flat !== undefined);
const N3_PLATFORM: string | undefined = n3Platform;
const N3_FLAT: FlatInstallConfig | undefined = n3Platform ? platforms[n3Platform].install_flat : undefined;
const N3_FLAT_PREFIX = N3_FLAT?.vendor_prefix ?? "/vendor/tg_";
const N3_FLAT_DATA_CURRENT = N3_FLAT?.data_current ?? device.paths.data_current;
const G2_PLATFORM = "zv900";
const G2_VERIFIED_FIRMWARE = platforms[G2_PLATFORM]?.latest ?? "";
const G2_VERIFIED_BUILD = G2_VERIFIED_FIRMWARE ? platformFirmwareBuild(G2_PLATFORM, G2_VERIFIED_FIRMWARE) : undefined;

function n3Contract(): { platform: string; flat: FlatInstallConfig } {
  if (!N3_PLATFORM || !N3_FLAT)
    throw new Error("contract/firmware.json has no platform with install_flat config (Goggles N3)");
  return { platform: N3_PLATFORM, flat: N3_FLAT };
}

function g2Contract(): PlatformFirmwareContract {
  const p = platforms[G2_PLATFORM];
  if (!p) throw new Error(`contract/firmware.json has no ${G2_PLATFORM} platform (DJI Goggles 2)`);
  return p;
}

function platformFirmware(platform: string): string {
  const p = platforms[platform];
  if (!p) throw new Error(`unknown platform ${JSON.stringify(platform)}`);
  if (p.latest) return p.latest;
  const versions = Object.keys(p.firmware);
  if (!versions.length) throw new Error(`contract/firmware.json has no firmware for ${platform}`);
  return versions[versions.length - 1];
}

function platformFirmwareBuild(platform: string, fw: string): string | undefined {
  const e = platforms[platform]?.firmware[fw];
  return e && typeof e === "object" && "build" in e && typeof (e as { build?: unknown }).build === "string"
    ? (e as { build: string }).build : undefined;
}

/** The target profile (and the firmware it checks against), from contract/*.json. */
export function getCompatProfile(target: CompatTarget = "n3", firmwareVersion?: string): CompatProfile {
  if (target === "n3") {
    const { platform, flat } = n3Contract();
    const fw = firmwareVersion ?? platformFirmware(platform);
    if (!Object.hasOwn(platforms[platform].firmware, fw))
      throw new Error(`firmware ${fw} is not ${platform} (${platformName(platform)})`);
    const info = firmwareInfo(fw, platform);
    const flatVendor = info.flat !== null;
    return {
      target, name: platformName(info.platform), platform: info.platform, firmware: fw, sdk: device.sdk,
      enforcing: flatVendor, flatVendor, installLayout: info.installLayout, currentDir: flat.data_current,
      ram: !flatVendor, usbMode: !flatVendor, bootStart: info.bootStart,
      vendorRoot: flat.data_current, dataRoot: device.paths.data_root,
    };
  }
  if (target === "g2") {
    g2Contract();
    const fw = firmwareVersion ?? platformFirmware(G2_PLATFORM);
    if (!Object.hasOwn(platforms[G2_PLATFORM].firmware, fw)) {
      const verified = platformFirmware(G2_PLATFORM);
      const build = platformFirmwareBuild(G2_PLATFORM, verified);
      throw new Error(`firmware ${fw} is not ${G2_PLATFORM} (${platformName(G2_PLATFORM)}); only verified Goggles 2 firmware ${verified}${build ? ` (build ${build})` : ""} is supported by the compatibility profile`);
    }
    const info = firmwareInfo(fw, G2_PLATFORM);
    return {
      target, name: platformName(info.platform), platform: info.platform, firmware: fw, sdk: device.sdk,
      enforcing: false, flatVendor: false, installLayout: "data", currentDir: device.paths.data_current,
      ram: false, usbMode: false, bootStart: info.bootStart,
      vendorRoot: device.paths.data_current, dataRoot: device.paths.data_root,
    };
  }
  if (target === "g3") {
    const platform = device.platform;
    const fw = firmwareVersion ?? platformFirmware(platform);
    if (!Object.hasOwn(platforms[platform].firmware, fw))
      throw new Error(`firmware ${fw} is not ${platform} (${platformName(platform)})`);
    const info = firmwareInfo(fw, platform);
    const flatVendor = info.flat !== null;
    return {
      target, name: platformName(info.platform), platform: info.platform, firmware: fw, sdk: device.sdk,
      enforcing: flatVendor, flatVendor, installLayout: info.installLayout, currentDir: device.paths.current,
      ram: !flatVendor, usbMode: !flatVendor, bootStart: info.bootStart,
      vendorRoot: device.paths.vendor_root, dataRoot: device.paths.data_root,
    };
  }
  throw new Error(`unknown compatibility target ${JSON.stringify(target)} (expected n3, g2 or g3)`);
}

export type CompatSeverity = "error" | "warning" | "info";

export interface CompatIssue {
  rule: string;
  severity: CompatSeverity;
  message: string;
  hint?: string;
  /** Mod-relative source path or install-relative artifact path. */
  file?: string;
  line?: number;
}

export interface CompatSource {
  /** Path relative to the mod checkout, with / separators. */
  path: string;
  text: string;
}

export interface CompatArtifact {
  /** Install-relative path, e.g. mods/my_mod/bin/tool or mods/my_mod/my_mod.so. */
  path: string;
  data: Uint8Array;
  mode?: string;
  label?: string;
}

export interface CompatContext {
  profile: CompatProfile;
  manifest: Manifest;
  sourceKind: "checkout" | "release";
  sources: CompatSource[];
  artifacts: CompatArtifact[];
}

export interface CompatRule {
  id: string;
  title: string;
  description: string;
  /** Default severity (a rule may return a different severity for a specific issue). */
  severity: CompatSeverity;
  /** Profile targets the rule applies to; omitted means every target. */
  targets?: CompatTarget[];
  /** Needs built artifacts; skipped for a source-only checkout with no artifacts. */
  artifactRule?: boolean;
  check(ctx: CompatContext): CompatIssue[];
}

export interface CompatReport {
  mod: { id: string; name: string; version: string; dir?: string } | null;
  target: CompatTarget;
  profile: CompatProfile;
  source: "checkout" | "release";
  ok: boolean;
  issues: CompatIssue[];
  summary: { errors: number; warnings: number; info: number };
}

export interface CompatCheckOptions {
  target?: CompatTarget;
  firmware?: string;
}

export interface CompatManifestOptions extends CompatCheckOptions {
  sourceKind?: "checkout" | "release";
  sources?: CompatSource[];
  artifacts?: CompatArtifact[];
  dir?: string;
}

const issue = (rule: string, severity: CompatSeverity, message: string, extra: Omit<CompatIssue, "rule" | "severity" | "message"> = {}): CompatIssue =>
  ({ rule, severity, message, ...extra });

// ---- source helpers -------------------------------------------------------

/** Replace C/C++ comments with spaces, keeping newlines so line numbers stay exact. Strings
 *  and character literals are kept (path literals are what several rules look for). */
export function stripComments(text: string): string {
  const out: string[] = [];
  let i = 0;
  let state: "code" | "line" | "block" | "string" | "char" = "code";
  while (i < text.length) {
    const c = text[i], d = text[i + 1];
    if (state === "code") {
      if (c === "/" && d === "/") { out.push(" ", " "); i += 2; state = "line"; continue; }
      if (c === "/" && d === "*") { out.push(" ", " "); i += 2; state = "block"; continue; }
      if (c === '"') { out.push(c); i++; state = "string"; continue; }
      if (c === "'") { out.push(c); i++; state = "char"; continue; }
      out.push(c); i++; continue;
    }
    if (state === "line") {
      if (c === "\n") { out.push("\n"); state = "code"; } else out.push(" ");
      i++; continue;
    }
    if (state === "block") {
      if (c === "*" && d === "/") { out.push(" ", " "); i += 2; state = "code"; continue; }
      out.push(c === "\n" ? "\n" : " ");
      i++; continue;
    }
    out.push(c);
    if (c === "\\" && i + 1 < text.length) { out.push(text[i + 1]); i += 2; continue; }
    if ((state === "string" && c === '"') || (state === "char" && c === "'")) state = "code";
    i++;
  }
  return out.join("");
}

interface SourceHit { source: CompatSource; line: number; text: string; }

function scanSources(ctx: CompatContext, pattern: RegExp): SourceHit[] {
  const hits: SourceHit[] = [];
  for (const source of ctx.sources) {
    const lines = stripComments(source.text).split("\n");
    for (let i = 0; i < lines.length; i++)
      if (pattern.test(lines[i])) hits.push({ source, line: i + 1, text: lines[i] });
  }
  return hits;
}

function uniqueMatches(line: string, pattern: RegExp): string[] {
  const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  return [...new Set(line.match(re) ?? [])];
}

function findAscii(data: Uint8Array, token: string): boolean {
  const pat = new TextEncoder().encode(token);
  if (!pat.length || data.length < pat.length) return false;
  let from = 0;
  while (from <= data.length - pat.length) {
    const idx = data.indexOf(pat[0], from);
    if (idx < 0 || idx + pat.length > data.length) return false;
    let ok = true;
    for (let k = 1; k < pat.length; k++) if (data[idx + k] !== pat[k]) { ok = false; break; }
    if (ok) return true;
    from = idx + 1;
  }
  return false;
}

// ---- source patterns ------------------------------------------------------

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const G3_PLATFORM = device.platform;
const G3_PLATFORM_UP = G3_PLATFORM.toUpperCase();
const HARDCODED_PATH = new RegExp([
  `${escapeRe(device.paths.vendor_root)}(?!\\w)`,
  `${escapeRe(device.paths.data_root)}(?!\\w)`,
  ...(N3_FLAT ? [escapeRe(N3_FLAT.vendor_prefix), escapeRe(N3_FLAT.boot_so)] : []),
].join("|"));
const SELINUX_TOKEN = new RegExp(`(?<!\\w)${escapeRe(device.paths.dev_mem)}(?!\\w)|\\bsetenforce\\b|\\/sys\\/fs\\/selinux|\\bselinux_state\\b|\\bruncon\\b|\\bsetcon\\s*\\(|\\bdevmem\\b`);
const G2_SELINUX_TOKEN = new RegExp(`(?:${SELINUX_TOKEN.source})|\\bselinux_enforcing\\b`);
const BOOT_TRIGGER = new RegExp(`\\b${escapeRe(device.init.payload_marker)}\\b|${escapeRe(device.files.cache_block)}`);
const G2_BOOT_TRIGGER = new RegExp([
  `\\b${escapeRe(device.init.payload_marker)}\\b`,
  escapeRe(device.paths.cache_dir),
  escapeRe(device.files.cache_block),
  `\\bTG_PATH_CACHE_DIR\\b`,
  `\\bTG_FILE_CACHE_BLOCK\\b`,
  `\\bTG_INIT_PAYLOAD_MARKER\\b`,
  `\\bTG_INIT_BOOT_TRIGGER_PROPERTY\\b`,
  `\\b${escapeRe(device.files.boot_rc)}\\b`,
  ...(N3_FLAT ? [escapeRe(N3_FLAT.boot_rc)] : []),
  `\\bTG_PATH_BOOT_RC\\b`,
  `\\bTG_FILE_BOOT_RC\\b`,
  `\\bctl\\.loadrc\\b`,
  escapeRe(device.init.boot_trigger_property),
].join("|"));
const MUTATE_CALL = /\b(?:mkdir|mkdirat|symlink|symlinkat|link|linkat|unlink|unlinkat|rename|renameat|renameat2|chmod|fchmodat|chown|fchownat|lchown|mount|umount|umount2|chcon|lsetxattr|setxattr|removexattr)\s*\(/;
const OPEN_CALL = /\b(?:open|openat|fopen|freopen|creat)\s*\(/;
const WRITE_FLAG = /\b(?:O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND)\b|["'](?:w|a|w\+|a\+|wb|ab|wb\+|ab\+)["']/;
const PROTECTED_PATH = /(?:^|[\s"'(=,])\/(?:vendor|system)(?:\/|["'\s,)]|$)/;
const G2_PROTECTED_PATH = new RegExp(`(?:${PROTECTED_PATH.source})|\\bboot\\.rc\\b|\\bctl\\.loadrc\\b`);
const EXEC_CALL = /\b(?:execl|execlp|execle|execv|execvp|execvpe|execve|fexecve|posix_spawnp?|system|popen|dlopen)\s*\(/;
const DATA_PATH = new RegExp(`TG_PATH_KIND_(?:RUN|DATA|FILES)\\b|TG_RUN_ROOT|TG_RUN_DIR|TG_DATA_DIR|TG_MOD_DIR|${escapeRe(device.paths.data_root)}(?!\\w)`);
const USB_MODE_SOURCE = /\/dev\/usb-ffs|\busb-ffs\b|sys\.usb\.config|\bTG_USB_[A-Z0-9_]+\b/;
const G3_SYMBOL = new RegExp(`\\b${escapeRe(G3_PLATFORM_UP)}[A-Za-z0-9_]*\\b|\\b${escapeRe(G3_PLATFORM)}[A-Za-z0-9_]*\\b`);
const G2_LINK_SOURCE = /\bTG_FILE_LINK(?:_LOCK)?\b|\blink\/link\.lock\b|\btinkerglass_link\b|\btg_stream\.h\b|\bTG_FILE_STREAM_SOCKET\b|\bstream\.sock\b|\bTG_STREAM_[A-Z0-9_]+\b/;
const G2_UI_LAYOUT = /\bMxBindableAbstractMenu[A-Za-z0-9_]*\b|\bCoreVerticalList_OnSetNoOfItems\b|\b0x248[uUlL]*(?!\w)|\b0x[bB]0[uUlL]*(?!\w)/;
const G2_REALVIEW = /\bdouble_tap\b|\bVstManager\b|\bVirtualLvManager\b|\btriggerNormalVstToggleRequest\b|\btriggerVirtualToggleRequestByIMU\b/;
const G2_INPUT = /\bomc_keys\b|\bTG_KEY_(?:BACK|OK|UP|DOWN|LEFT|RIGHT)_(?:DEV|CODE)\b|\bTG_BYPASS_KEY_CODE\b|\/dev\/input\/event/;
const G2_ARTIFACT_TOKENS: { token: string; what: string; severity: "error" | "warning" }[] = [
  { token: "/vendor/tinkerglass", what: "G3 versioned /vendor path", severity: "error" },
  { token: "/vendor/tg_", what: "N3 flat /vendor path", severity: "error" },
  { token: "/cache/upgrade_test", what: "boot trigger path", severity: "error" },
  { token: "dji.tinkerglass.boot", what: "G3/N3 boot property", severity: "error" },
  { token: "link/link.lock", what: "core.link lock", severity: "warning" },
  { token: "stream.sock", what: "control-link stream socket", severity: "warning" },
];
const G2_BOOT_OWNED = new RegExp([
  escapeRe(device.init.audio_service_property),
  escapeRe(device.init.trigger_property),
  escapeRe(device.paths.boot_music_marker),
  escapeRe(device.paths.mute_sound),
  `\\bTG_PATH_BOOT_MUSIC_MARKER\\b`,
  `\\bTG_PATH_MUTE_SOUND\\b`,
  `\\bTG_INIT_AUDIO_SERVICE_PROPERTY\\b`,
  `\\bTG_INIT_TRIGGER_PROPERTY\\b`,
].join("|"));
const HEX_BYTE = "0x[0-9a-fA-F]{1,2}[uUlL]*(?!\\w)";
const BYTE_LIST = `${HEX_BYTE}(?:\\s*,\\s*${HEX_BYTE})*`;
const BYTE_TABLE_DECL = new RegExp(`^\\s*(?:[A-Za-z_][A-Za-z0-9_]*\\s+)+(?:\\*+\\s*)?[A-Za-z_][A-Za-z0-9_]*\\s*\\[[^\\]]*\\]\\s*=\\s*\\{\\s*${BYTE_LIST}\\s*(?:,\\s*)?(?:\\}\\s*)?(?:;\\s*)?$`);
const BYTE_TABLE_CONT = new RegExp(`^\\s*${BYTE_LIST}\\s*(?:,\\s*)?(?:\\}\\s*)?(?:;\\s*)?$`);
/** A generated byte-table declaration/continuation line (e.g. a seed H.264 frame), not an executable expression. */
function isByteTableLine(text: string): boolean {
  return BYTE_TABLE_DECL.test(text) || BYTE_TABLE_CONT.test(text);
}

// ---- artifact helpers -----------------------------------------------------

interface ExpectedArtifact { path: string; kind: "preload" | "bin"; }

function expectedArtifacts(manifest: Manifest): ExpectedArtifact[] {
  const out: ExpectedArtifact[] = [];
  if (manifest.build?.preload) out.push({ path: preloadPath(manifest.id), kind: "preload" });
  for (const name of Object.keys(manifest.build?.bins ?? {}))
    out.push({ path: `${modRoot(manifest.id)}/bin/${name}`, kind: "bin" });
  return out;
}

const elfCache = new WeakMap<Uint8Array, ElfInfo | Error>();

function artifactElf(data: Uint8Array): ElfInfo | Error {
  let cached = elfCache.get(data);
  if (!cached) {
    try { cached = inspectElf(data); } catch (e) { cached = e instanceof Error ? e : new Error(String(e)); }
    elfCache.set(data, cached);
  }
  return cached;
}

function artifactMap(ctx: CompatContext): Map<string, CompatArtifact> {
  return new Map(ctx.artifacts.map((a) => [a.path, a]));
}

function vendorWriteIssues(ctx: CompatContext, id: string, pattern: RegExp, message: string, hint: string): CompatIssue[] {
  const out: CompatIssue[] = [];
  for (const hit of scanSources(ctx, pattern)) {
    const mutates = MUTATE_CALL.test(hit.text);
    const writes = /\bcreat\s*\(/.test(hit.text) || (OPEN_CALL.test(hit.text) && WRITE_FLAG.test(hit.text));
    if (!mutates && !writes) continue;
    out.push(issue(id, "error", message, { file: hit.source.path, line: hit.line, hint }));
  }
  return out;
}

function usbModeIssues(ctx: CompatContext, id: string, targetName: string): CompatIssue[] {
  const out: CompatIssue[] = scanSources(ctx, USB_MODE_SOURCE).map((hit) =>
    issue(id, "error", `tinkerglass USB mode is unavailable on ${targetName}; /dev/usb-ffs cannot be used`, {
      file: hit.source.path, line: hit.line,
      hint: `guard or disable USB-dependent code on ${targetName}; keep the mod usable without USB video/control endpoints`,
    }));
  for (const a of ctx.artifacts)
    if (findAscii(a.data, "/dev/usb-ffs"))
      out.push(issue(id, "error", `built file contains /dev/usb-ffs (tinkerglass USB mode is unavailable on ${targetName})`, {
        file: a.path, hint: `guard or disable USB-dependent code on ${targetName}`,
      }));
  return out;
}

function g3SymbolIssues(ctx: CompatContext, id: string, targetName: string, targetPlatform: string): CompatIssue[] {
  const out: CompatIssue[] = [];
  for (const hit of scanSources(ctx, G3_SYMBOL)) {
    const tokens = uniqueMatches(hit.text, new RegExp(G3_SYMBOL.source, "g"));
    out.push(issue(id, "warning", `G3-specific name ${tokens.map((t) => JSON.stringify(t)).join(", ")}; verify it exists or falls back on ${targetName} (${targetPlatform})`, {
      file: hit.source.path, line: hit.line,
      hint: "resolve the target symbol name or check the dlsym result and keep a working fallback",
    }));
  }
  for (const a of ctx.artifacts)
    if (findAscii(a.data, G3_PLATFORM_UP))
      out.push(issue(id, "warning", `built file contains a ${G3_PLATFORM_UP} (G3) symbol name; verify ${targetName} (${targetPlatform}) compatibility`,
        { file: a.path, hint: "add a fallback for the target symbol name or check dlsym at runtime" }));
  return out;
}

// ---- rules ----------------------------------------------------------------

const RULES: CompatRule[] = [
  // manifest
  {
    id: "manifest.legacy",
    title: "Schema 2 manifest",
    description: "Schema 2 manifests cannot declare platforms; a schema 3 manifest is required to state firmware compatibility. A legacy firmware list that omits the target firmware is also reported.",
    severity: "warning",
    check(ctx) {
      const m = ctx.manifest;
      if (m.schema !== 2) return [];
      const base = { rule: "manifest.legacy", severity: "warning" as const, file: "mod.json" };
      const out: CompatIssue[] = [{
        ...base,
        message: `schema 2 manifest cannot declare platforms.${ctx.profile.platform}; upgrade to schema 3 to declare support explicitly`,
        hint: `add "platforms": { "${ctx.profile.platform}": "${firmwareSemver(ctx.profile.firmware)}" } after verifying on the device`,
      }];
      if (m.firmware?.length && !m.firmware.includes(ctx.profile.firmware))
        out.push({ ...base, message: `legacy firmware list (${m.firmware.join(", ")}) does not include ${ctx.profile.firmware}` });
      return out;
    },
  },
  {
    id: "manifest.sdk",
    title: "Mod SDK range",
    description: "The manifest's sdk range must accept the SDK version of the bundle/loader the mod is checked against.",
    severity: "error",
    check(ctx) {
      const m = ctx.manifest;
      if (m.schema !== 3) return [];
      if (satisfies(ctx.profile.sdk, m.sdk)) return [];
      return [issue("manifest.sdk", "error", `requires mod SDK ${m.sdk}, but this SDK is ${ctx.profile.sdk}`, {
        file: "mod.json", hint: `widen "sdk" to include ${ctx.profile.sdk} (keeping the APIs you use)`,
      })];
    },
  },
  {
    id: "manifest.platform-missing",
    title: "Target platform not declared",
    description: "A schema 3 mod must list the target platform in platforms; otherwise installation on that platform is blocked.",
    severity: "error",
    check(ctx) {
      const m = ctx.manifest;
      if (m.schema !== 3 || Object.hasOwn(m.platforms, ctx.profile.platform)) return [];
      const declared = Object.keys(m.platforms).join(", ") || "none";
      const fw = firmwareSemver(ctx.profile.firmware);
      const hint = ctx.profile.target === "g2"
        ? `verify on the device, then add "platforms": { "${ctx.profile.platform}": "${fw}" } (Goggles 2: exact version only until more builds are verified)`
        : `verify on the device, then add "platforms": { "${ctx.profile.platform}": "${fw}" } (or a range like "^${fw}")`;
      return [issue("manifest.platform-missing", "error", `platforms has no "${ctx.profile.platform}" entry (declared: ${declared}); installation on ${ctx.profile.name} firmware ${ctx.profile.firmware} is blocked`, {
        file: "mod.json", hint,
      })];
    },
  },
  {
    id: "manifest.platform-range",
    title: "Target firmware outside platform range",
    description: "The platforms range for the target platform must include the checked firmware version.",
    severity: "error",
    check(ctx) {
      const m = ctx.manifest;
      if (m.schema !== 3 || !Object.hasOwn(m.platforms, ctx.profile.platform)) return [];
      if (supportsFirmware(m, ctx.profile.platform, ctx.profile.firmware)) return [];
      return [issue("manifest.platform-range", "error", `platforms.${ctx.profile.platform} (${m.platforms[ctx.profile.platform]}) does not include firmware ${ctx.profile.firmware}; installation is blocked`, {
        file: "mod.json", hint: `include ${firmwareSemver(ctx.profile.firmware)} in the range after verifying on the device`,
      })];
    },
  },

  // source
  {
    id: "source.hardcoded-path",
    title: "Hard-coded tinkerglass device path",
    description: `Mods must resolve paths through tg_host.path() or the TG_* environment variables. On N3 files live flat as ${N3_FLAT_PREFIX}* in /vendor and under ${N3_FLAT_DATA_CURRENT}; on Goggles 2 versions live under ${device.paths.data_current}, so hard-coded paths break.`,
    severity: "error",
    check(ctx) {
      return scanSources(ctx, HARDCODED_PATH).map((hit) => {
        const paths = uniqueMatches(hit.text, new RegExp(HARDCODED_PATH.source, "g"));
        const n3 = ctx.profile.flatVendor;
        const g2 = ctx.profile.installLayout === "data";
        const where = n3 ? " does not resolve on N3" : g2 ? " does not resolve on Goggles 2 (data-only layout)" : "";
        const hint = n3
          ? `use h->path(TG_PATH_KIND_*), $TG_RUN_ROOT/$TG_DATA_DIR/$TG_CONFIG_FILE (executables/libs live as flat ${N3_FLAT_PREFIX}* files)`
          : g2
            ? `use h->path(TG_PATH_KIND_*), $TG_CURRENT_DIR/$TG_RUN_ROOT/$TG_DATA_DIR/$TG_CONFIG_FILE (Goggles 2 versions live under ${ctx.profile.currentDir})`
            : "use h->path(TG_PATH_KIND_*) or the TG_* environment variables";
        return issue("source.hardcoded-path", n3 || g2 ? "error" : "warning",
          `hard-coded device path ${paths.map((p) => JSON.stringify(p)).join(", ")}${where}`, {
            file: hit.source.path, line: hit.line, hint,
          });
      });
    },
  },
  {
    id: "n3.selinux-bypass",
    title: "SELinux or kernel-memory access",
    description: "N3 keeps SELinux enforcing and returns EPERM for /dev/mem; mods run in u:r:dji_services:s0 and cannot change the mode.",
    severity: "error",
    targets: ["n3"],
    check(ctx) {
      return scanSources(ctx, SELINUX_TOKEN).map((hit) =>
        issue("n3.selinux-bypass", "error", "N3 keeps SELinux enforcing; mods cannot change SELinux mode or write kernel memory", {
          file: hit.source.path, line: hit.line,
          hint: "remove setenforce//dev/mem/devmem/runcon/setcon access; use tg_host APIs and the Enforcing-compatible paths",
        }));
    },
  },
  {
    id: "n3.boot-trigger",
    title: "Upgrade-test boot trigger access",
    description: "/cache/upgrade_test and its saved command are the stock update-test boot trigger; a mod must not read or write it.",
    severity: "error",
    targets: ["n3"],
    check(ctx) {
      return scanSources(ctx, BOOT_TRIGGER).map((hit) =>
        issue("n3.boot-trigger", "error", `${device.paths.cache_dir} is the stock boot trigger; a mod must not touch it`, {
          file: hit.source.path, line: hit.line, hint: "boot start is managed by tinkerglass (tg boot on|off)",
        }));
    },
  },
  {
    id: "n3.vendor-write",
    title: "Write or namespace change in /vendor or /system",
    description: "On N3 /vendor is a flat read-only directory: no directories/symlinks may be created, nothing relabeled, and no stock or system partition may be modified.",
    severity: "error",
    targets: ["n3"],
    check(ctx) {
      return vendorWriteIssues(ctx, "n3.vendor-write", PROTECTED_PATH,
        "direct write or directory/mount/relabel operation on /vendor or /system",
        "write only under run/data/config from h->path(); tgd owns /vendor installation and boot files");
    },
  },
  {
    id: "n3.data-exec",
    title: "Execute or dlopen from a data/run path",
    description: `On N3 Enforcing, dji_services may read /data (run/, data/) but cannot execute or mmap binaries from it; only flat ${N3_FLAT_PREFIX}* files in /vendor are executable and core.menu/tgd resolve those.`,
    severity: "warning",
    targets: ["n3"],
    check(ctx) {
      const out: CompatIssue[] = [];
      for (const source of ctx.sources) {
        const text = stripComments(source.text);
        if (!EXEC_CALL.test(text) || !DATA_PATH.test(text)) continue;
        const lines = text.split("\n");
        const line = Math.max(1, lines.findIndex((l) => EXEC_CALL.test(l)) + 1);
        out.push(issue("n3.data-exec", "warning", "exec or dlopen is used together with a mod data/run path; /data is not executable by dji_services on N3", {
          file: source.path, line,
          hint: `install helpers through build.bins and start them via a menu entry (flat ${N3_FLAT_PREFIX}* file)`,
        }));
      }
      return out;
    },
  },
  {
    id: "n3.usb-mode",
    title: "Tinkerglass USB mode usage",
    description: "The tinkerglass USB mode is unavailable on the N3 (flat /vendor backend), so /dev/usb-ffs endpoints cannot be created or used.",
    severity: "error",
    targets: ["n3"],
    check(ctx) {
      return usbModeIssues(ctx, "n3.usb-mode", "N3");
    },
  },
  {
    id: "n3.g3-symbol",
    title: "G3-specific symbol or name",
    description: `Names containing ${G3_PLATFORM_UP}/${G3_PLATFORM} refer to Goggles 3 (${G3_PLATFORM}) resources or symbols; verify they exist (or have a fallback) on N3 (${N3_PLATFORM ?? "zv300"}).`,
    severity: "warning",
    targets: ["n3"],
    check(ctx) {
      return g3SymbolIssues(ctx, "n3.g3-symbol", "N3", N3_PLATFORM ?? "zv300");
    },
  },
  {
    id: "g2.vendor-write",
    title: "Write or namespace change in /vendor, /system or boot files",
    description: "Goggles 2 never writes or remounts /vendor and has no boot.rc: no directories/symlinks/links/renames/unlinks, mounts or relabels on /vendor, /system or boot files.",
    severity: "error",
    targets: ["g2"],
    check(ctx) {
      return vendorWriteIssues(ctx, "g2.vendor-write", G2_PROTECTED_PATH,
        "direct write or directory/mount/relabel operation on /vendor, /system or boot files",
        "write only under run/data/config from h->path(); the Goggles 2 runtime owns its /data/tinkerglass tree and boot hook and never writes /vendor");
    },
  },
  {
    id: "g2.selinux-bypass",
    title: "SELinux switch, kernel-memory or domain switch access",
    description: "The Goggles 2 runtime owns the single build-gated SELinux switch and launches the UI with runcon; mods must not change SELinux mode, write kernel memory or switch domains.",
    severity: "error",
    targets: ["g2"],
    check(ctx) {
      return scanSources(ctx, G2_SELINUX_TOKEN).map((hit) =>
        issue("g2.selinux-bypass", "error", "the Goggles 2 runtime owns the SELinux switch; mods cannot change SELinux mode, write kernel memory or switch domains", {
          file: hit.source.path, line: hit.line,
          hint: "remove setenforce//sys/fs/selinux/selinux_state/selinux_enforcing//dev/mem/devmem/runcon/setcon access; use tg_host APIs",
        }));
    },
  },
  {
    id: "g2.boot-trigger",
    title: "Goggles 2 boot trigger or boot file access",
    description: "/cache/upgrade_test, its saved command, boot.rc and ctl.loadrc belong to the runtime-owned Goggles 2 boot hook; dji.tinkerglass.boot is a G3/N3-only init property with no role in the G2 data-only boot. A mod must not touch them.",
    severity: "error",
    targets: ["g2"],
    check(ctx) {
      return scanSources(ctx, G2_BOOT_TRIGGER).map((hit) =>
        issue("g2.boot-trigger", "error", "reference to the Goggles 2 runtime-owned boot hook (/cache/upgrade_test, boot.rc, ctl.loadrc) or the G3/N3-only dji.tinkerglass.boot property", {
          file: hit.source.path, line: hit.line,
          hint: "boot start is managed by tinkerglass (tg boot on|off); do not read or write the trigger or boot files",
        }));
    },
  },
  {
    id: "g2.usb-mode",
    title: "Tinkerglass USB mode usage",
    description: "The tinkerglass USB mode and its control-link endpoints are unavailable on Goggles 2, so /dev/usb-ffs endpoints cannot be created or used.",
    severity: "error",
    targets: ["g2"],
    check(ctx) {
      return usbModeIssues(ctx, "g2.usb-mode", "Goggles 2");
    },
  },
  {
    id: "g2.g3-symbol",
    title: "G3-specific symbol or name",
    description: `Names containing ${G3_PLATFORM_UP}/${G3_PLATFORM} refer to Goggles 3 (${G3_PLATFORM}) resources or symbols; verify they exist (or have a fallback) on Goggles 2 (${G2_PLATFORM}).`,
    severity: "warning",
    targets: ["g2"],
    check(ctx) {
      return g3SymbolIssues(ctx, "g2.g3-symbol", "Goggles 2", G2_PLATFORM);
    },
  },
  {
    id: "g2.core-unavailable",
    title: "Requires or uses core.link",
    description: "Goggles 2 starts core.hub (it serves the GFLY IMU) but no core.link/control-link streams in the data layout; a manifest requiring core.link is an error and source use is unverified.",
    severity: "error",
    targets: ["g2"],
    check(ctx) {
      const out: CompatIssue[] = [];
      const requires = ctx.manifest.schema === 3 ? Object.keys(ctx.manifest.requires ?? {}) : ctx.manifest.requires ?? [];
      for (const dep of requires)
        if (dep === "core.link")
          out.push(issue("g2.core-unavailable", "error", `requires ${dep}, which is unavailable on Goggles 2`, {
            file: "mod.json", hint: `remove ${dep} from requires or guard the feature on Goggles 2`,
          }));
      const firstPerFile = (pattern: RegExp): { hit: SourceHit; count: number }[] => {
        const byFile = new Map<string, { hit: SourceHit; count: number }>();
        const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
        for (const hit of scanSources(ctx, pattern)) {
          const found = Math.max(1, hit.text.match(global)?.length ?? 0);
          const seen = byFile.get(hit.source.path);
          if (seen) seen.count += found;
          else byFile.set(hit.source.path, { hit, count: found });
        }
        return [...byFile.values()];
      };
      for (const { hit, count } of firstPerFile(G2_LINK_SOURCE))
        out.push(issue("g2.core-unavailable", "warning",
          `uses the tinkerglass control link (core.link) or its stream API, which is unavailable on Goggles 2 (${count} reference${count === 1 ? "" : "s"} in this file)`, {
            file: hit.source.path, line: hit.line, hint: "remove the dependency or guard control-link/stream code on Goggles 2",
          }));
      return out;
    },
  },
  {
    id: "g2.realview",
    title: "Goggles 3-only Real View / double-tap code",
    description: "Goggles 2 has no front cameras or Real View; the double_tap setting and VstManager/VirtualLvManager tap hooks are Goggles 3-only.",
    severity: "warning",
    targets: ["g2"],
    check(ctx) {
      return scanSources(ctx, G2_REALVIEW).map((hit) => {
        const tokens = uniqueMatches(hit.text, new RegExp(G2_REALVIEW.source, "g"));
        return issue("g2.realview", "warning", `Goggles 3-only Real View/double-tap API or setting ${tokens.map((t) => JSON.stringify(t)).join(", ")}; it has no effect on Goggles 2`, {
          file: hit.source.path, line: hit.line,
          hint: "guard Real View / double_tap code or omit the setting effect on Goggles 2 (no front cameras)",
        });
      });
    },
  },
  {
    id: "g2.ui-layout",
    title: "Goggles 3 EW/UI layout assumption",
    description: "Goggles 2 EW/UI menus, item/action offsets and frame descriptor plane count differ from Goggles 3; verify calls, sizes and offsets on Goggles 2.",
    severity: "warning",
    targets: ["g2"],
    check(ctx) {
      const out: CompatIssue[] = [];
      for (const hit of scanSources(ctx, G2_UI_LAYOUT)) {
        const tokens = uniqueMatches(hit.text, new RegExp(G2_UI_LAYOUT.source, "g"));
        // Generated byte tables (e.g. a seed H.264 frame) contain 0xb0 as data, not as an EW/UI offset.
        const reported = isByteTableLine(hit.text)
          ? tokens.filter((t) => !/^0x[bB]0[uUlL]*$/.test(t))
          : tokens;
        if (!reported.length) continue;
        out.push(issue("g2.ui-layout", "warning", `G3-specific EW/UI layout or offset ${reported.map((t) => JSON.stringify(t)).join(", ")}; verify it on Goggles 2`, {
          file: hit.source.path, line: hit.line,
          hint: "verify EW/UI struct offsets and sizes on Goggles 2 (fw 01.12.0000); they differ from Goggles 3",
        }));
      }
      return out;
    },
  },
  {
    id: "g2.input",
    title: "Raw input or Goggles 3 key assumption",
    description: "Goggles 2 input is the Back button (event0, code 202) and the cyttsp5_mt touchpad (event7; contract keys_g2), not the Goggles 3 joystick/omc_keys or raw evdev keys; use the SDK UI APIs or contract keys_g2.",
    severity: "warning",
    targets: ["g2"],
    check(ctx) {
      return scanSources(ctx, G2_INPUT).map((hit) => {
        const tokens = uniqueMatches(hit.text, new RegExp(G2_INPUT.source, "g"));
        return issue("g2.input", "warning", `raw input or G3 key assumption ${tokens.map((t) => JSON.stringify(t)).join(", ")}; verify input on Goggles 2`, {
          file: hit.source.path, line: hit.line,
          hint: "use the SDK UI APIs instead of raw evdev; on Goggles 2 the Back button is event0 code 202 and navigation is the touchpad (contract keys_g2)",
        });
      });
    },
  },
  {
    id: "g2.boot-owned",
    title: "Goggles 2 runtime-owned boot or audio state",
    description: "The Goggles 2 runtime owns the audio service property, stock UI service property, boot-music marker and mute-sound file; mods must not read or write them.",
    severity: "warning",
    targets: ["g2"],
    check(ctx) {
      return scanSources(ctx, G2_BOOT_OWNED).map((hit) => {
        const tokens = uniqueMatches(hit.text, new RegExp(G2_BOOT_OWNED.source, "g"));
        return issue("g2.boot-owned", "warning", `references Goggles 2 runtime-owned state ${tokens.map((t) => JSON.stringify(t)).join(", ")}`, {
          file: hit.source.path, line: hit.line,
          hint: "leave these to the runtime; use the SDK audio/UI hooks instead of properties, markers or sounds files",
        });
      });
    },
  },
  {
    id: "g2.range-unverified",
    title: "Goggles 2 firmware range not exact",
    description: `Only verified firmware ${G2_VERIFIED_FIRMWARE}${G2_VERIFIED_BUILD ? ` (build ${G2_VERIFIED_BUILD})` : ""} is the Goggles 2 compatibility profile's exact firmware; platforms.${G2_PLATFORM} must be the exact version ${firmwareSemver(G2_VERIFIED_FIRMWARE)}, not a wildcard or range.`,
    severity: "warning",
    targets: ["g2"],
    check(ctx) {
      const m = ctx.manifest;
      if (m.schema !== 3 || !Object.hasOwn(m.platforms, ctx.profile.platform)) return [];
      const range = m.platforms[ctx.profile.platform].trim();
      const exact = firmwareSemver(ctx.profile.firmware);
      if (range === exact) return [];
      const build = platformFirmwareBuild(ctx.profile.platform, ctx.profile.firmware);
      return [issue("g2.range-unverified", "warning", `platforms.${ctx.profile.platform} is ${JSON.stringify(range)}, but only the exact firmware ${exact}${build ? ` (build ${build})` : ""} is a verified Goggles 2 build`, {
        file: "mod.json",
        hint: `use "platforms": { "${ctx.profile.platform}": "${exact}" } until another Goggles 2 build is verified`,
      })];
    },
  },

  // built artifacts
  {
    id: "g2.artifact-paths",
    artifactRule: true,
    title: "G3/N3 path, property or control-link name in a built file",
    description: "Goggles 2 versions live under /data/tinkerglass/current and core.link is unavailable; prebuilt files embedding G3/N3 paths, the boot property or control-link names will not work there.",
    severity: "error",
    targets: ["g2"],
    check(ctx) {
      const out: CompatIssue[] = [];
      for (const a of ctx.artifacts)
        for (const t of G2_ARTIFACT_TOKENS)
          if (findAscii(a.data, t.token))
            out.push(issue("g2.artifact-paths", t.severity, `built file contains ${JSON.stringify(t.token)} (${t.what}), which does not apply to the Goggles 2 data layout`, {
              file: a.path, hint: "resolve paths and features at runtime via tg_host/env or guard them for Goggles 2",
            }));
      return out;
    },
  },
  {
    id: "artifact.missing",
    artifactRule: true,
    title: "Declared artifact missing",
    description: "Every preload library and binary declared in build.preload/build.bins must exist in a built release.",
    severity: "error",
    check(ctx) {
      const have = artifactMap(ctx);
      return expectedArtifacts(ctx.manifest).filter((e) => !have.has(e.path))
        .map((e) => issue("artifact.missing", "error", `missing ${e.path} (declared in build.${e.kind === "preload" ? "preload" : `bins`})`, {
          file: e.path, hint: "rebuild the mod release (pnpm tg dev build)",
        }));
    },
  },
  {
    id: "artifact.elf",
    artifactRule: true,
    title: "Not an AArch64 PIE ELF",
    description: "Preload libraries and programs must be valid 64-bit little-endian AArch64 ELF shared objects/PIE executables (the goggles are arm64).",
    severity: "error",
    check(ctx) {
      const have = artifactMap(ctx);
      const out: CompatIssue[] = [];
      for (const e of expectedArtifacts(ctx.manifest)) {
        const a = have.get(e.path);
        if (!a) continue;
        const info = artifactElf(a.data);
        if (info instanceof Error) {
          out.push(issue("artifact.elf", "error", `not a valid 64-bit ELF file: ${info.message}`, { file: a.path }));
          continue;
        }
        if (info.machine !== EM_AARCH64)
          out.push(issue("artifact.elf", "error", `not an AArch64 ELF (e_machine ${info.machine}); the goggles run arm64`, {
            file: a.path, hint: "compile with the Android NDK aarch64 toolchain (pnpm tg dev build)",
          }));
        if (info.type !== ET_DYN)
          out.push(issue("artifact.elf", "error", `not a shared object or PIE executable (e_type ${info.type})`, {
            file: a.path, hint: "build libraries with -shared -fPIC and programs with -fPIE -pie",
          }));
      }
      return out;
    },
  },
  {
    id: "artifact.elf-needed",
    artifactRule: true,
    title: "Disallowed shared library dependency",
    description: "Only bionic's libc.so, libdl.so, libm.so and liblog.so may be DT_NEEDED by a mod artifact.",
    severity: "error",
    check(ctx) {
      const have = artifactMap(ctx);
      const out: CompatIssue[] = [];
      for (const e of expectedArtifacts(ctx.manifest)) {
        const a = have.get(e.path);
        if (!a) continue;
        const info = artifactElf(a.data);
        if (info instanceof Error) continue;
        const bad = info.needed.filter((n) => !ALLOWED_NEEDED.has(n));
        if (bad.length)
          out.push(issue("artifact.elf-needed", "error", `needs ${bad.join(", ")}; allowed: ${[...ALLOWED_NEEDED].join(", ")}`, {
            file: a.path, hint: "link only bionic libc/libdl/libm/liblog; bundle code in your mod instead of external libraries",
          }));
      }
      return out;
    },
  },
  {
    id: "artifact.elf-textrel",
    artifactRule: true,
    title: "Text relocations",
    description: "Android's loader rejects ELF files with text relocations.",
    severity: "error",
    check(ctx) {
      const have = artifactMap(ctx);
      const out: CompatIssue[] = [];
      for (const e of expectedArtifacts(ctx.manifest)) {
        const a = have.get(e.path);
        if (!a) continue;
        const info = artifactElf(a.data);
        if (info instanceof Error || !info.textrel) continue;
        out.push(issue("artifact.elf-textrel", "error", "has text relocations, which Android's loader rejects", {
          file: a.path, hint: "compile with -fPIC/-fPIE (the standard build flags do this)",
        }));
      }
      return out;
    },
  },
  {
    id: "artifact.preload-symbols",
    artifactRule: true,
    title: "Missing preload exports",
    description: "A preload library must export TG_MOD's symbols (tg_mod_id, tg_mod_sdk_major/minor/patch) and tg_mod_init with default visibility.",
    severity: "error",
    check(ctx) {
      if (!ctx.manifest.build?.preload) return [];
      const a = artifactMap(ctx).get(preloadPath(ctx.manifest.id));
      if (!a) return [];
      const info = artifactElf(a.data);
      if (info instanceof Error) return [];
      const missing = ["tg_mod_id", "tg_mod_init", "tg_mod_sdk_major", "tg_mod_sdk_minor", "tg_mod_sdk_patch"]
        .filter((n) => !info.exports.has(n));
      if (!missing.length) return [];
      return [issue("artifact.preload-symbols", "error", `preload library is missing exported symbol(s) ${missing.join(", ")}`, {
        file: a.path,
        hint: "declare TG_MOD(\"<id>\") and export tg_mod_init with __attribute__((visibility(\"default\"))) (preloads compile with -fvisibility=hidden)",
      })];
    },
  },
  {
    id: "artifact.preload-id",
    artifactRule: true,
    title: "Preload mod id mismatch",
    description: "The tg_mod_id string embedded by TG_MOD must equal the manifest id.",
    severity: "error",
    check(ctx) {
      if (!ctx.manifest.build?.preload) return [];
      const a = artifactMap(ctx).get(preloadPath(ctx.manifest.id));
      if (!a) return [];
      const info = artifactElf(a.data);
      if (info instanceof Error || !info.exports.has("tg_mod_id")) return [];
      const id = info.symbolString("tg_mod_id");
      if (id === undefined)
        return [issue("artifact.preload-id", "error", "could not read tg_mod_id from the preload library", { file: a.path })];
      if (id === ctx.manifest.id) return [];
      return [issue("artifact.preload-id", "error", `tg_mod_id is ${JSON.stringify(id)}, expected ${JSON.stringify(ctx.manifest.id)}`, {
        file: a.path, hint: `make TG_MOD(${JSON.stringify(ctx.manifest.id)}) and the manifest id match`,
      })];
    },
  },
  {
    id: "artifact.preload-sdk",
    artifactRule: true,
    title: "Preload SDK version incompatible",
    description: "The SDK version embedded in a preload library must have the same major as the loader and be no newer: a loader at X.Y.Z accepts X.* up to X.Y.Z.",
    severity: "error",
    check(ctx) {
      if (!ctx.manifest.build?.preload) return [];
      const a = artifactMap(ctx).get(preloadPath(ctx.manifest.id));
      if (!a) return [];
      const info = artifactElf(a.data);
      if (info instanceof Error) return [];
      if (!["tg_mod_sdk_major", "tg_mod_sdk_minor", "tg_mod_sdk_patch"].every((n) => info.exports.has(n))) return [];
      const ma = info.symbolInt32("tg_mod_sdk_major"), mi = info.symbolInt32("tg_mod_sdk_minor"), pa = info.symbolInt32("tg_mod_sdk_patch");
      if (ma === undefined || mi === undefined || pa === undefined)
        return [issue("artifact.preload-sdk", "error", "could not read the embedded SDK version from the preload library", { file: a.path })];
      const modSdk = `${ma}.${mi}.${pa}`;
      if (valid(modSdk) === modSdk && major(modSdk) === major(ctx.profile.sdk) && lte(modSdk, ctx.profile.sdk)) return [];
      return [issue("artifact.preload-sdk", "error", `built against mod SDK ${modSdk}, incompatible with the app SDK ${ctx.profile.sdk} (same major, no newer)`, {
        file: a.path, hint: "rebuild with the current SDK (pnpm tg dev build)",
      })];
    },
  },
  {
    id: "check.source-scan-skipped",
    title: "Source rules not run on a built release",
    description: "A release archive contains compiled files only; source-level rules need a checkout (--dir=<checkout>).",
    severity: "info",
    check(ctx) {
      if (ctx.sourceKind !== "release") return [];
      return [issue("check.source-scan-skipped", "info", "built release checked (manifest and ELF artifacts); run with --dir=<checkout> to scan the source code as well")];
    },
  },
];

/** The rule catalogue, in report order. Add a rule here to extend the framework. */
export const COMPAT_RULES: readonly CompatRule[] = RULES;

function firmwareSemver(version: string): string {
  return version.split(".").map((part) => String(Number(part))).join(".");
}

// ---- runners --------------------------------------------------------------

function summarize(issues: CompatIssue[]): CompatReport["summary"] {
  const s = { errors: 0, warnings: 0, info: 0 };
  for (const i of issues) s[i.severity === "error" ? "errors" : i.severity === "warning" ? "warnings" : "info"]++;
  return s;
}

function makeReport(mod: CompatReport["mod"], profile: CompatProfile, source: CompatReport["source"], issues: CompatIssue[]): CompatReport {
  const summary = summarize(issues);
  return { mod, target: profile.target, profile, source, ok: summary.errors === 0, issues, summary };
}

function runRules(ctx: CompatContext): CompatIssue[] {
  const out: CompatIssue[] = [];
  const hasArtifacts = ctx.sourceKind === "release" || ctx.artifacts.length > 0;
  for (const rule of COMPAT_RULES) {
    if (rule.targets && !rule.targets.includes(ctx.profile.target)) continue;
    if (rule.artifactRule && !hasArtifacts) continue;
    out.push(...rule.check(ctx));
  }
  return out;
}

/** Check an already-validated manifest, optionally with sources and/or built artifacts. */
export function checkManifest(manifest: Manifest, opts: CompatManifestOptions = {}): CompatReport {
  const profile = getCompatProfile(opts.target, opts.firmware);
  const sourceKind = opts.sourceKind ?? "checkout";
  const ctx: CompatContext = {
    profile, manifest, sourceKind,
    sources: opts.sources ?? [], artifacts: opts.artifacts ?? [],
  };
  return makeReport({ id: manifest.id, name: manifest.name, version: manifest.version, ...(opts.dir ? { dir: opts.dir } : {}) },
    profile, sourceKind, runRules(ctx));
}

/** Folder names are not trusted for discovery; only the manifest validation decides. */
export function discoverModDirs(root: string): string[] {
  return [
    ...globSync("device/core/*/mod.json", { cwd: root }),
    ...globSync("mods/*/mod.json", { cwd: root }),
  ].sort().map((p) => join(root, p.replace(/[\\/]mod\.json$/, "")));
}

const SOURCE_EXT = /\.(?:c|h|cc|cpp|cxx|hpp|hxx|m|mm|s|S)$/;
const SKIP_DIRS = new Set([".git", "node_modules", "test", "tests", "out", "dist", "build", "target"]);

function collectSources(dir: string): CompatSource[] {
  const out: CompatSource[] = [];
  const walk = (abs: string, rel: string) => {
    let entries;
    try { entries = readdirSync(abs, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(join(abs, e.name), rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isFile() && SOURCE_EXT.test(e.name)) {
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (/(^|\/)gen\/tg_[a-z0-9_]+_contract\.h$/.test(path)) continue;   // generated for a build target, not the mod's code
        try {
          out.push({ path, text: readFileSync(join(abs, e.name), "utf8") });
        } catch { /* unreadable file: skip it */ }
      }
    }
  };
  walk(dir, "");
  return out;
}

function invalidReport(rule: string, message: string, profile: CompatProfile, source: "checkout" | "release"): CompatReport {
  return makeReport(null, profile, source, [issue(rule, "error", message)]);
}

/** Check a mod checkout: mod.json plus its C/C++ sources (tests are skipped). No device or NDK needed. */
export function checkModDir(dir: string, opts: CompatCheckOptions = {}): CompatReport {
  const profile = getCompatProfile(opts.target, opts.firmware);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, "mod.json"), "utf8"));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return invalidReport("manifest.invalid", `cannot read mod.json: ${msg}`, profile, "checkout");
  }
  let manifest: Manifest;
  try {
    manifest = validateManifest(raw, "mod.json");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return invalidReport("manifest.invalid", msg, profile, "checkout");
  }
  return checkManifest(manifest, { ...opts, sourceKind: "checkout", sources: collectSources(dir), dir });
}

/** Check a standalone built mod release archive (tinkerglass-mod.zip): manifest + ELF artifacts. */
export async function checkRelease(zip: Uint8Array, opts: CompatCheckOptions = {}): Promise<CompatReport> {
  const profile = getCompatProfile(opts.target, opts.firmware);
  let release;
  try {
    release = await readModRelease(zip);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return invalidReport("release.invalid", msg, profile, "release");
  }
  const manifest = release.meta.manifest;
  const artifacts: CompatArtifact[] = [];
  for (const e of expectedArtifacts(manifest)) {
    const data = release.files.get(e.path);
    const meta = release.meta.files.find((f) => f.path === e.path);
    if (data) artifacts.push({ path: e.path, data, ...(meta ? { mode: meta.mode, label: meta.label } : {}) });
  }
  return checkManifest(manifest, { ...opts, sourceKind: "release", sources: [], artifacts });
}

export function relativeModPath(root: string, dir: string): string {
  return relative(root, dir).split(sep).join("/");
}
