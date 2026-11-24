// Install planner: bundle + selection → the staging tree, the device index and
// the generated menu file. Pure (no device access), shared by web and CLI.
import { sha256Hex, type Bundle, type BundleMod, type FileEntry } from "./bundle.ts";
import { device } from "./contract.ts";
import { dirName, isCore, modRoot, preloadPath } from "./manifest.ts";

/** Core modules in preload order. */
export const CORE_ORDER = ["core.display", "core.menu"];

export interface Selection {
  mods: string[];         // ids the user chose (core modules are always added)
  bootStart: boolean;     // arm boot start after a successful install
}

export interface Resolved {
  mods: BundleMod[];
  warnings: string[];
}

/** Add required modules, reject conflicts and unknown ids, warn about firmware. */
export function resolveSelection(bundle: Bundle, wanted: string[], firmware: string | null): Resolved {
  const byId = new Map(bundle.meta.mods.map((m) => [m.manifest.id, m]));
  const chosen = new Set<string>(bundle.meta.mods.filter((m) => isCore(m.manifest.id)).map((m) => m.manifest.id));
  const warnings: string[] = [];
  const add = (id: string, why: string) => {
    if (chosen.has(id)) return;
    const m = byId.get(id);
    if (!m) throw new Error(`${why}: no mod "${id}" in this bundle`);
    chosen.add(id);
    for (const r of m.manifest.requires ?? []) add(r, `${id} requires ${r}`);
  };
  for (const id of wanted) add(id, "selection");
  for (const id of chosen)
    for (const c of byId.get(id)!.manifest.conflicts ?? [])
      if (chosen.has(c)) throw new Error(`${id} conflicts with ${c}; choose one`);
  const mods = [...chosen].map((id) => byId.get(id)!);
  for (const m of mods) {
    const fw = m.manifest.firmware;
    if (fw && firmware && !fw.includes(firmware))
      warnings.push(`${m.manifest.name} was tested on firmware ${fw.join(", ")}, not ${firmware}`);
  }
  return { mods, warnings };
}

export interface StageFile {
  path: string;
  data: Uint8Array;
  entry: FileEntry;
}

export interface Plan {
  version: string;
  id: string;
  dir: string;              // v<version>-<id> on the device
  index: string;
  files: StageFile[];
  mods: BundleMod[];
  warnings: string[];
  bootStart: boolean;       // arm boot start after the install
}

/** One line per menu entry: id, priority, label, subtitle, icon, run, args. */
export function menuText(mods: BundleMod[]): string {
  const clean = (s: string) => s.replace(/[\t\r\n]/g, " ").trim();
  const rows: { prio: number; line: string }[] = [];
  for (const m of mods) {
    const root = modRoot(m.manifest.id);
    (m.manifest.menu ?? []).forEach((e, i) => {
      rows.push({
        prio: e.priority ?? 500,
        line: [
          `${m.manifest.id}.${i}`, String(e.priority ?? 500), clean(e.label), clean(e.subtitle ?? ""),
          e.icon ? `${root}/${e.icon}` : "", `${root}/bin/${e.run}`, (e.args ?? []).join(" "),
        ].join("\t"),
      });
    });
  }
  rows.sort((a, b) => a.prio - b.prio);
  return rows.map((r) => r.line + "\n").join("");
}

/**
 * The settings the goggles' settings app shows, from each mod's config schema
 * (the device parses no JSON). Tab-separated:
 *   tinkerglass-settings 1
 *   mod   <id> <name>
 *   bool  <id> <key> <default 1|0> <label>
 *   enum  <id> <key> <default> <label> <option|option|…>
 *   int   <id> <key> <default> <label> <min|max|step[|unit]>   (a slider on the goggles)
 *   live  <id> <key>        after its field: the mod applies it by itself, no reload
 * String settings are left out (no keyboard on the goggles). Readers skip
 * lines they don't know, so a new line kind needs no new version.
 */
export function settingsText(mods: BundleMod[]): string {
  const lines = ["tinkerglass-settings\t1"];
  for (const m of mods) {
    const fields = Object.entries(m.manifest.config ?? {}).filter(([, f]) => f.type !== "string");
    if (!fields.length) continue;
    const id = m.manifest.id;
    lines.push(["mod", id, m.manifest.name.replace(/[\t\r\n]/g, " ")].join("\t"));
    for (const [k, f] of fields) {
      if (f.type === "bool") lines.push(["bool", id, k, f.default ? "1" : "0", f.label].join("\t"));
      else if (f.type === "enum") lines.push(["enum", id, k, String(f.default), f.label, (f.options ?? []).join("|")].join("\t"));
      else lines.push(["int", id, k, String(f.default), f.label,
        [f.min ?? 0, f.max ?? 100, f.step ?? 1, ...(f.unit ? [f.unit] : [])].join("|")].join("\t"));
      if (f.live) lines.push(["live", id, k].join("\t"));
    }
  }
  return lines.join("\n") + "\n";
}

export async function makePlan(bundle: Bundle, sel: Selection, firmware: string | null): Promise<Plan> {
  const { mods, warnings } = resolveSelection(bundle, sel.mods, firmware);
  /* the boot rc is part of every version; it only runs when init parses it
   * after the trigger set ctl.loadrc, and `tgd arm` is what plants that */
  const bootRc = device.files.boot_rc;
  const files: StageFile[] = [];
  const take = (e: FileEntry) => {
    const data = bundle.files.get(e.path);
    if (!data) throw new Error(`bundle lacks ${e.path}`);
    files.push({ path: e.path, data, entry: e });
  };
  for (const e of bundle.meta.runtime.files) take(e);
  for (const m of mods) for (const e of m.files) take(e);

  const menu = new TextEncoder().encode(menuText(mods));
  const menuEntry: FileEntry = {
    path: device.files.menu, sha256: await sha256Hex(menu), size: menu.length, mode: "0644", label: "file",
  };
  files.push({ path: menuEntry.path, data: menu, entry: menuEntry });
  const settings = new TextEncoder().encode(settingsText(mods));
  files.push({
    path: device.files.settings, data: settings,
    entry: { path: device.files.settings, sha256: await sha256Hex(settings), size: settings.length, mode: "0644", label: "file" },
  });
  files.sort((a, b) => a.path.localeCompare(b.path));

  const idHash = await sha256Hex(new TextEncoder().encode(files.map((f) => `${f.path} ${f.entry.sha256}\n`).join("")));
  const id = idHash.slice(0, 8);
  const order = (id: string) => (CORE_ORDER.includes(id) ? CORE_ORDER.indexOf(id) : 100);
  const preload = mods
    .filter((m) => m.manifest.build?.preload)
    .sort((a, b) => order(a.manifest.id) - order(b.manifest.id) || a.manifest.id.localeCompare(b.manifest.id))
    .map((m) => preloadPath(m.manifest.id));

  const lines = [`tinkerglass-index ${device.index_format}`, `version ${bundle.meta.version}`, `id ${id}`, `sdk ${device.sdk}`];
  for (const f of files) {
    const e = f.entry;
    lines.push(`file ${e.path} ${e.mode} ${e.label} ${e.sha256} ${e.size}`);
  }
  lines.push(`preload ${device.files.loader}`, ...preload.map((p) => `preload ${p}`));
  for (const m of mods) lines.push(`mod ${m.manifest.id} ${m.manifest.version} ${isCore(m.manifest.id) ? "core" : "mod"}`);
  for (const m of mods) lines.push(`dir ${dirName(m.manifest.id)}`);
  lines.push(`boot_rc ${bootRc}`);

  return {
    version: bundle.meta.version, id, dir: `v${bundle.meta.version}-${id}`,
    index: lines.join("\n") + "\n", files, mods, warnings, bootStart: sel.bootStart,
  };
}

/** Default selection: every non-experimental mod marked default. */
export function defaultSelection(bundle: Bundle): string[] {
  return bundle.meta.mods
    .filter((m) => !isCore(m.manifest.id) && m.manifest.default && !m.manifest.experimental)
    .map((m) => m.manifest.id);
}
