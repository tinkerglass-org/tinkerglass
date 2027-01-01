// SPDX-License-Identifier: AGPL-3.0-or-later
// Offline only. No connection, mount, install, launch or boot changes.
import { checkRuntimeLayout, readBundle, sha256Hex } from "../../core/src/bundle.ts";
import { device, firmware, firmwareInfo } from "../../core/src/contract.ts";
import { makePlan } from "../../core/src/plan.ts";

const platform = firmware.g2.platform;
export type RamPath = {
  path: string;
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

/** Observations must describe effective directories in the runtime's own
 * context. A parent mount or a shell permission does not prove either. */
export function storageIssues(versionBytes: number, inputs: RamInputs): string[] {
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
  for (const path of new Set([roots.data_root, roots.config, roots.data, roots.state, roots.log,
                              roots.run, roots.run_ui, roots.tmp, roots.analog_dir, pigeon])) {
    const rows = paths.filter(r => r.path === path);
    if (rows.length !== 1) { issues.push(`${path}: missing or ambiguous observation`); continue; }
    const r = rows[0];
    if (r.fs !== "tmpfs" || r.writable !== true) issues.push(`${path}: writable tmpfs unconfirmed`);
    if ((path === roots.data_root || path === pigeon) && r.executable !== true)
      issues.push(`${path}: execution unconfirmed`);
    if (!r.storage || !Number.isSafeInteger(r.available) || r.available < 0) {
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
export async function rehearseG2(zip: Uint8Array, version: string, inputs: RamInputs) {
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
  const versionBytes = [...tree.values()].reduce((size, data) => size + data.length, 0);
  const viewer = tree.get("mods/analog/bin/analog_view");
  if (!viewer || !new TextDecoder().decode(viewer).includes("PRW1"))
    throw new Error("missing row-capable analog viewer");
  return {
    bundle: bundle.meta.version, version, mods: plan.mods.map(m => m.manifest.id),
    filesIncludingIndex: tree.size, versionBytes, receiverBytes: inputs.receiverBytes,
    minimumPayloadBytes: versionBytes + inputs.receiverBytes,
    minimumStagingBytes: versionBytes + inputs.receiverStageBytes,
    bootStart: plan.bootStart, viewerSha256: await sha256Hex(viewer),
    warnings: plan.warnings, storageIssues: storageIssues(versionBytes, inputs),
    scope: "Offline estimate only. Excludes working memory, logs, filesystem overhead and launcher support.",
  };
}
