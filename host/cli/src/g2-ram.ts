// SPDX-License-Identifier: AGPL-3.0-or-later
// Offline only. No connection, mount, install, launch or boot changes.
import { checkRuntimeLayout, readBundle, sha256Hex } from "../../core/src/bundle.ts";
import { device, firmware, firmwareInfo } from "../../core/src/contract.ts";
import { dirName } from "../../core/src/mod/manifest.ts";
import { makePlan } from "../../core/src/plan.ts";

const platform = firmware.g2.platform;
export type RamPath = {
  path: string;
  mount?: string;         // effective mount point in the runtime namespace
  storage: string;       // same filesystem must have the same ID
  fs: string;
  writable: boolean;
  executable: boolean;
  available: number;
};
export interface RamInputs {
  pigeon: string;
  receiverBytes: number;
  receiverStageBytes: number;  // archive capacity plus the staging helper’s reserve
  paths: RamPath[];
}

/** Mirror tgd/tree.c, including mutable directories for every selected module. */
export function runtimePaths(pigeon: string, ids: string[]) {
  const { paths, tree } = device;
  const key = (k: string) => paths[k as keyof typeof paths];
  const names = ids.map(dirName);
  return [...new Set([...tree.data_dirs.map(key), paths.tmp, paths.analog_dir,
    ...tree.mod_dirs.flatMap(k => names.map(name => key(k) + "/" + name)),
    ...tree.shared_dirs.filter(d => names.includes(d.split("/")[0])).map(d => paths.run + "/" + d),
    pigeon])];
}

/** Observations must describe effective directories in the runtime's own
 * context. A parent mount or a shell permission does not prove either. */
export function storageIssues(versionBytes: number, inputs: RamInputs, ids: string[] = []): string[] {
  const { pigeon, receiverBytes, receiverStageBytes, paths } = inputs;
  const roots = device.paths;
  if (!pigeon.startsWith(roots.data_root + "/") || pigeon.split("/").slice(1).some(s => !s || s === "." || s === ".."))
    throw new Error("unexpected Pigeon stage path");
  for (const n of [versionBytes, receiverBytes])
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error("missing payload size");
  if (!Number.isSafeInteger(receiverStageBytes) || receiverStageBytes <= receiverBytes)
    throw new Error("missing receiver staging overhead");
  const issues: string[] = [];
  const volumes = new Map<string, { available: number; required: number }>();
  const app = paths.find(r => r.path === roots.data_root);
  for (const path of runtimePaths(pigeon, ids)) {
    const rows = paths.filter(r => r.path === path);
    if (rows.length !== 1) { issues.push(`${path}: missing or ambiguous observation`); continue; }
    const r = rows[0];
    if (r.fs !== "tmpfs" || r.writable !== true) issues.push(`${path}: writable tmpfs unconfirmed`);
    if ((path === roots.data_root || path === pigeon) && r.executable !== true)
      issues.push(`${path}: execution unconfirmed`);
    if (path === pigeon) {
      if (r.mount !== pigeon || r.storage === app?.storage)
        issues.push(path + ": dedicated receiver tmpfs unconfirmed");
    } else if (r.storage !== app?.storage || r.mount !== roots.data_root) {
      issues.push(path + ": outside the dedicated Tinker tmpfs");
    }
    if (typeof r.storage !== "string" || !r.storage.trim() || !Number.isSafeInteger(r.available) || r.available < 0) {
      issues.push(`${path}: unknown capacity`); continue;
    }
    const volume = volumes.get(r.storage) ?? { available: r.available, required: 0 };
    volume.available = Math.min(volume.available, r.available);
    volume.required += path === roots.data_root ? versionBytes : path === pigeon ? receiverStageBytes : 0;
    volumes.set(r.storage, volume);
  }
  for (const [name, v] of volumes)
    if (v.available <= v.required) issues.push(`${name}: no room beyond ${v.required} staging bytes`);
  return issues;
}

/** Use the production selector and index writer. Verify every file, including
 * generated manifests and settings, without staging a file on a device. */
export async function sessionFiles(zip: Uint8Array, version: string) {
  const bundle = await readBundle(zip, "local");
  if (bundle.meta.platform !== platform || firmwareInfo(version, platform).status !== "supported")
    throw new Error("expected a named G2 bundle and supported firmware");
  checkRuntimeLayout(platform, bundle.files);
  const plan = await makePlan(bundle, { mods: ["analog"], bootStart: false }, version, platform);
  if (plan.bootStart || /^boot_rc /m.test(plan.index)) throw new Error("unexpected boot action");
  const tree = new Map<string, Uint8Array>();
  tree.set(device.files.index, new TextEncoder().encode(plan.index));
  for (const f of plan.files) {
    if (tree.has(f.path) || f.data.length !== f.entry.size || await sha256Hex(f.data) !== f.entry.sha256)
      throw new Error(`invalid staged content: ${f.path}`);
    tree.set(f.path, f.data);
  }

  const program = "mods/analog/bin/analog_view";
  const viewer = tree.get(program);
  if (!viewer || !plan.files.some(f => f.path === program && f.entry.mode === "0755") ||
      !new TextDecoder().decode(viewer).includes("PRW1"))
    throw new Error("missing row-capable analog viewer");
  return { plan, tree, viewer, version };
}

export async function rehearseG2(files: Awaited<ReturnType<typeof sessionFiles>>, inputs: RamInputs) {
  const { plan, tree, viewer, version } = files;
  const versionBytes = [...tree.values()].reduce((size, data) => size + data.length, 0);
  const mods = plan.mods.map(m => m.manifest.id);
  return {
    bundle: plan.version, version, mods, versionDir: plan.dir,
    requiredPaths: runtimePaths(inputs.pigeon, mods),
    filesIncludingIndex: tree.size, versionBytes, receiverBytes: inputs.receiverBytes,
    minimumPayloadBytes: versionBytes + inputs.receiverBytes,
    minimumStagingBytes: versionBytes + inputs.receiverStageBytes,
    bootStart: plan.bootStart, viewerSha256: await sha256Hex(viewer),
    warnings: plan.warnings, storageIssues: storageIssues(versionBytes, inputs, mods),
    scope: "Offline estimate only. Excludes working memory, logs, filesystem overhead and launcher support.",
  };
}
