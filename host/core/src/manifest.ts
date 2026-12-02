// Mod manifest (mod.json): types and validation. Used by the build,
// the install planner and the web app. See docs/mods.md.

import { valid, validRange } from "semver";

export interface MenuEntry {
  label: string;
  subtitle?: string;
  icon?: string;          // file in the mod's assets (NC01 RGBA)
  run: string;            // name of one of build.bins
  args?: string[];
  priority?: number;
}

export interface ConfigField {
  type: "bool" | "string" | "enum" | "int";
  label: string;
  default: boolean | string | number;
  options?: string[];     // enum: the values, shown as they are written
  min?: number;           // int
  max?: number;
  step?: number;
  unit?: string;          // int: shown after the value, e.g. "%"
  live?: boolean;         // the mod picks up a change by itself: saving needs no UI reload
  help?: string;
}

export interface DataSlot {
  label: string;
  accept: string;         // MIME pattern for the web file picker
  file: string;           // name under data/<id>/
  max_kb: number;
  help?: string;
}

export interface BuildUnit {
  src: string[];          // globs relative to the mod directory
  libs?: string[];        // -l<lib>
  cflags?: string[];
  include?: string[];     // -I directories relative to the mod directory
  use?: ("ui" | "nanopb")[];   // SDK libraries compiled in (device/lib/<name>)
}

export interface BuildProto {
  proto: string;
  options: string;
  out: string;
  generated: string[];
}

/** SDK libraries a program can use (device/lib/<name>). */
export const SDK_LIBS = ["ui", "nanopb"] as const;

interface ManifestFields {
  id: string;
  name: string;
  version: string;
  summary: string;
  description?: string;
  authors?: string[];
  license?: string;
  links?: { source?: string; homepage?: string; issues?: string; companions?: { label: string; url: string }[] };
  firmware?: string[];    // formal versions it was tested on; omitted = any
  default?: boolean;
  experimental?: boolean;
  capabilities?: string[];
  build?: { preload?: BuildUnit; bins?: Record<string, BuildUnit>; protos?: BuildProto[] };
  assets?: string[];      // globs relative to the mod directory
  menu?: MenuEntry[];
  config?: Record<string, ConfigField>;
  data?: Record<string, DataSlot>;
  web?: { panel?: string };
}

export type Manifest = ManifestFields & (
  | { schema: 2; requires?: string[]; conflicts?: string[] }
  | { schema: 3; tinkerglass: string; requires?: Record<string, string>; conflicts?: Record<string, string> }
);

const ID = /^(core\.)?[a-z][a-z0-9_]{1,31}$/;
const TOKEN = /^[A-Za-z0-9._+-]{1,63}$/;
const ARG = /^[A-Za-z0-9._,:=/+-]{1,64}$/;
const KEY = /^[a-z][a-z0-9_]{0,31}$/;

/** Throws with a readable message when the manifest is invalid. */
export function validateManifest(m: unknown, where = "mod.json"): Manifest {
  const fail = (msg: string): never => { throw new Error(`${where}: ${msg}`); };
  if (!m || typeof m !== "object") fail("not an object");
  const x = m as Manifest;
  if (x.schema !== 2 && x.schema !== 3) fail("schema must be 2 or 3");
  if (typeof x.id !== "string" || !ID.test(x.id)) fail(`bad id ${JSON.stringify(x.id)}`);
  if (typeof x.name !== "string" || !x.name) fail("name missing");
  if (typeof x.version !== "string" || !TOKEN.test(x.version)) fail("bad version");
  if (typeof x.summary !== "string" || !x.summary) fail("summary missing");
  if (x.schema === 3) {
    if (x.capabilities !== undefined && (!Array.isArray(x.capabilities) ||
        x.capabilities.some((capability) => typeof capability !== "string" || !capability.trim() || /[\x00-\x1f\x7f]/.test(capability))))
      fail("capabilities must be an array of descriptions without control characters");
    if (isCore(x.id)) fail("schema 3 is reserved for external mods");
    if (!/^\d/.test(x.version) || !valid(x.version)) fail("version must be a SemVer version");
    if (typeof x.tinkerglass !== "string" || !x.tinkerglass.trim() || !validRange(x.tinkerglass))
      fail("tinkerglass must be a SemVer range");
    if (x.web !== undefined && (!x.web || typeof x.web !== "object" || Array.isArray(x.web) ||
        typeof x.web.panel !== "string" || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(x.web.panel) ||
        x.web.panel.split("/").some((part) => part === "." || part === "..")))
      fail("web.panel must be a relative panel source path");
    for (const [field, constraints] of [["requires", x.requires], ["conflicts", x.conflicts]] as const) {
      if (constraints === undefined) continue;
      if (!constraints || typeof constraints !== "object" || Array.isArray(constraints))
        fail(`${field} must be a map of mod ids to SemVer ranges`);
      for (const [id, range] of Object.entries(constraints)) {
        if (!ID.test(id)) fail(`${field}: bad mod id ${JSON.stringify(id)}`);
        if (typeof range !== "string" || !range.trim() || !validRange(range))
          fail(`${field}: ${id} must have a SemVer range`);
      }
    }
  } else {
    for (const [field, ids] of [["requires", x.requires], ["conflicts", x.conflicts]] as const) {
      if (ids !== undefined && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !ID.test(id))))
        fail(`${field} must be an array of mod ids`);
    }
  }
  const bins = Object.keys(x.build?.bins ?? {});
  if (x.build?.protos !== undefined) {
    const path = (value: unknown) => typeof value === "string" &&
      /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(value) &&
      !value.split("/").some((part) => part === "." || part === "..");
    if (!Array.isArray(x.build.protos) || x.build.protos.some((proto) => {
      if (!proto || typeof proto !== "object" || Array.isArray(proto) || !path(proto.proto) ||
          !path(proto.options) || !path(proto.out) || !Array.isArray(proto.generated)) return true;
      const name = proto.proto.split("/").pop()!;
      if (!name.endsWith(".proto") || name === ".proto") return true;
      const stem = name.slice(0, -6);
      return proto.generated.length !== 2 ||
        !proto.generated.includes(`${stem}.pb.c`) || !proto.generated.includes(`${stem}.pb.h`);
    }))
      fail("build.protos must declare relative schema, options, output and generated filenames");
    const outputs = new Set<string>();
    const inputs = new Set(x.build.protos.flatMap((proto) => [proto.proto, proto.options]));
    for (const proto of x.build.protos)
      for (const name of proto.generated) {
        const output = `${proto.out}/${name}`;
        if (outputs.has(output) || inputs.has(output)) fail("build.protos has overlapping input or output files");
        outputs.add(output);
      }
  }
  for (const b of bins) if (!/^[a-z][a-z0-9_]{0,31}$/.test(b)) fail(`bad binary name ${b}`);
  for (const u of [x.build?.preload, ...Object.values(x.build?.bins ?? {})])
    for (const l of u?.use ?? []) if (!(SDK_LIBS as readonly string[]).includes(l)) fail(`unknown SDK library ${l}`);
  for (const e of x.menu ?? []) {
    if (!e.label) fail("menu entry without label");
    if (!bins.includes(e.run)) fail(`menu entry runs unknown binary ${e.run}`);
    for (const a of e.args ?? []) if (!ARG.test(a)) fail(`bad menu argument ${a}`);
  }
  for (const [k, f] of Object.entries(x.config ?? {})) {
    if (!KEY.test(k)) fail(`bad config key ${k}`);
    if (!["bool", "string", "enum", "int"].includes(f.type)) fail(`config ${k}: bad type`);
    // labels and values travel in the device's tab-separated settings file
    const TEXT = /^[^\t\r\n|]{1,60}$/;
    if (typeof f.label !== "string" || !TEXT.test(f.label)) fail(`config ${k}: bad label`);
    if (f.live !== undefined && typeof f.live !== "boolean") fail(`config ${k}: live must be true or false`);
    if (f.type === "enum") {
      if (!Array.isArray(f.options) || f.options.length < 2 || f.options.length > 12) fail(`config ${k}: 2 to 12 options`);
      for (const o of f.options!) if (!TEXT.test(o) || o !== o.trim()) fail(`config ${k}: bad option ${JSON.stringify(o)}`);
      if (!f.options!.includes(String(f.default))) fail(`config ${k}: default not in options`);
    }
    if (f.type === "int") {
      const min = f.min ?? 0, max = f.max ?? 100, step = f.step ?? 1;
      if (![min, max, step, f.default].every(Number.isInteger) || min >= max || step <= 0) fail(`config ${k}: bad int range`);
      if (Number(f.default) < min || Number(f.default) > max) fail(`config ${k}: default out of range`);
      if (f.unit !== undefined && (typeof f.unit !== "string" || !/^[^\t\r\n|]{1,8}$/.test(f.unit))) fail(`config ${k}: bad unit`);
    }
  }
  for (const [k, d] of Object.entries(x.data ?? {})) {
    if (!KEY.test(k)) fail(`bad data slot ${k}`);
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(d.file)) fail(`data ${k}: bad file name`);
  }
  if (!x.build?.preload && !bins.length) fail("a mod needs build.preload (code in the stock UI) or build.bins (programs)");
  return x;
}

/** Core modules (first-party, always installed) are the ones with the core. prefix.
 *  Mods are not typed otherwise: what a mod does follows from what it contains. */
export const isCore = (id: string) => id.startsWith("core.");

/** run/ and data/ directory name of a module: core.display → display */
export function dirName(id: string): string {
  return id.startsWith("core.") ? id.slice(5) : id;
}

/** Install-relative directory of a module's files. */
export function modRoot(id: string): string {
  return id.startsWith("core.") ? "core" : `mods/${id}`;
}

/** Install-relative path of a module's preload library. */
export function preloadPath(id: string): string {
  return id.startsWith("core.") ? `core/${dirName(id)}.so` : `mods/${id}/${id}.so`;
}

/** Whether saving these keys needs a UI reload (a restart of the mods): yes unless all are live. */
export function needsReload(m: Manifest, keys: string[]): boolean {
  return keys.some((k) => !m.config?.[k]?.live);
}

/** Serialize config values as the device-side key=value file. */
export function configText(m: Manifest, values: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [k, f] of Object.entries(m.config ?? {})) {
    let v = k in values ? values[k] : f.default;
    if (f.type === "bool") v = v ? "1" : "0";
    const s = String(v).replace(/[\r\n]/g, " ");
    lines.push(`${k}=${s}`);
  }
  return lines.join("\n") + (lines.length ? "\n" : "");
}

/** Parse a key=value config file (as read back from the goggles). */
export function parseConfig(m: Manifest, text: string): Record<string, boolean | string | number> {
  const raw = new Map<string, string>();
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) raw.set(line.slice(0, i), line.slice(i + 1));
  }
  const out: Record<string, boolean | string | number> = {};
  for (const [k, f] of Object.entries(m.config ?? {})) {
    const v = raw.get(k);
    if (v === undefined) out[k] = f.default;
    else if (f.type === "bool") out[k] = v === "1";
    else if (f.type === "int") out[k] = Number.parseInt(v, 10) || 0;
    else out[k] = v;
  }
  return out;
}
