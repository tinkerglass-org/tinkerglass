// Flat install pipeline for enforcing firmware (Goggles N3, zv300): plan -> data files as su ->
// flat /vendor preloads via the two-domain push -> optional gps.default.so boot hook (patched copy
// of the user's own stock file, original kept under backup_dir). Start/stop via the vendor launcher
// and uninstall/restore share the maintenance lock (docs/t1-enforcing.md).
import type { Bundle } from "./bundle.ts";
import { device, type FirmwareInfo } from "./contract.ts";
import { shOk, shq, type Device } from "./device.ts";
import { makeFlatPlan, type FlatPlan } from "./flat.ts";
import { md5Hex, patchGpsHook } from "./gpshook.ts";
import { makePlan, type Plan, type Selection } from "./plan.ts";
import { checkVendorFiles, flatVendorPath, pushVendorFiles, removeVendorFiles, type ServiceRunner } from "./vendorpush.ts";
import { FLAT_STATE_DIR, parseFlatIndex, stopFlatSession } from "./flatsession.ts";

export interface FlatInstallOpts {
  /** patch /vendor/lib64/gps.default.so and install the original under backup_dir (requires explicit opt-in and firmware support) */
  bootHook?: boolean;
  log?: (s: string) => void;
}

export interface FlatInstallResult {
  plan: Plan;
  flat: FlatPlan;
  /** true when the boot hook was already present or has just been installed */
  gpsPatched: boolean;
}

async function readInventory(dev: Device, path: string): Promise<string[]> {
  let bytes: Uint8Array;
  try { bytes = await dev.pull(path); }
  catch (error) {
    const parent = path.slice(0, path.lastIndexOf("/"));
    const dirs = [device.paths.data_root, parent];
    const absent = dirs.map((d) => `test ! -L ${shq(d)} && (test ! -e ${shq(d)} || test -x ${shq(d)})`).join(" && ");
    if ((await dev.sh(`${absent} && test ! -L ${shq(path)} && test ! -e ${shq(path)}`)).code === 0) return [];
    throw error;
  }
  const index = parseFlatIndex(new TextDecoder().decode(bytes));
  if (!index) throw new Error(`invalid inventory at ${path}`);
  return index.vendor;
}

async function ownedFiles(dev: Device, cfg: NonNullable<FirmwareInfo["flat"]>) {
  const files = new Set([
    ...await readInventory(dev, `${cfg.data_current}/flat.index`),
    ...await readInventory(dev, `${cfg.data_current}/flat.pending`),
  ]);
  for (const dest of files) {
    flatVendorPath(dest);
    if (!dest.startsWith(cfg.vendor_prefix) && dest !== cfg.boot_so && dest !== cfg.boot_script)
      throw new Error(`unowned vendor file in inventory: ${dest}`);
  }
  return files;
}

async function publish(dev: Device, path: string, data: Uint8Array) {
  await dev.push(`${path}.part`, data, 0o644);
  await shOk(dev, `mv -f ${shq(path + ".part")} ${shq(path)}`);
}

async function withMutation<T>(dev: Device, log: (msg: string) => void, change: () => Promise<T>): Promise<T> {
  const lock = shq(`${FLAT_STATE_DIR}/mutation.lock`);
  await shOk(dev, `mkdir -p ${shq(FLAT_STATE_DIR)} && mkdir ${lock}`);
  try {
    await stopFlatSession(dev, { log });
    await shOk(dev, `test ! -e ${shq(FLAT_STATE_DIR + "/launch.lock")}`);
    return await change();
  } finally {
    await shOk(dev, `rmdir ${lock}`);
  }
}

export async function installFlat(
  dev: Device,
  bundle: Bundle,
  sel: Selection,
  fw: FirmwareInfo,
  runService: ServiceRunner,
  opts: FlatInstallOpts = {},
): Promise<FlatInstallResult> {
  const log = opts.log ?? (() => {});
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg)
    throw new Error(`${fw.platform} firmware ${fw.version ?? "unknown"} does not use the flat /vendor layout`);
  const arm = fw.bootStart && sel.bootStart && opts.bootHook === true;
  const plan = await makePlan(bundle, { ...sel, bootStart: arm }, fw.version, fw.platform);
  const flat = await makeFlatPlan(plan, fw);
  checkVendorFiles(fw, flat.vendor);
  if (arm && !flat.vendor.some((f) => f.dest === cfg.boot_so)) throw new Error("missing GPS dependency");
  if (arm) checkVendorFiles(fw, [{ dest: cfg.gps_lib, data: new Uint8Array() }], true);
  return withMutation(dev, log, async () => {
    const previous = await ownedFiles(dev, cfg);
    const current = new Set(flat.vendor.map((f) => f.dest));
    const pending = `${cfg.data_current}/flat.pending`;
    const index = `${cfg.data_current}/flat.index`;
    if (!arm && md5Hex(await dev.pull(cfg.gps_lib)) !== cfg.gps_md5_stock.toLowerCase())
      throw new Error("manual install requires stock GPS; restore stock before updating");

    // 1. data files under data_current as su (adb push into /data)
    const dirs = new Set<string>();
    for (const k of device.tree.data_dirs) dirs.add(device.paths[k as keyof typeof device.paths]);
    for (const k of device.tree.mod_dirs) {
      const base = device.paths[k as keyof typeof device.paths];
      for (const d of flat.modDirs) dirs.add(`${base}/${d}`);
    }
    for (const f of flat.data) dirs.add(f.dest.replace(/\/[^/]+$/, ""));
    log(`creating data directories under ${cfg.data_current}…`);
    await shOk(dev, `umask 022; mkdir -p ${[...dirs].map(shq).join(" ")}`);
    // Retain both inventories until replacement and retirement have been verified.
    const inventory = ["tinkerglass-flat 1", ...Array.from(new Set([...previous, ...current]), (d) => `file vendor ${d}`)];
    await publish(dev, pending, new TextEncoder().encode(inventory.join("\n")));
    await shOk(dev, `rm -f ${shq(index)}`);
    for (const f of flat.data) if (f.dest !== index) await dev.push(f.dest, f.data, Number.parseInt(f.mode, 8));

    // 2. preload libraries flat in /vendor through the two-domain push
    await pushVendorFiles(dev, fw, flat.vendor.map((f) => ({ dest: f.dest, data: f.data, mode: f.mode })), runService, log);

    // 3. boot hook in the user's own gps.default.so
    let gpsPatched = false;
    if (arm) {
      const cur = await dev.pull(cfg.gps_lib);
      const md5 = md5Hex(cur);
      if (md5 === cfg.gps_md5_patched.toLowerCase()) {
        log("gps.default.so boot hook already present");
        gpsPatched = true;
      } else {
        const patched = patchGpsHook(cur, cfg, "add");
        await shOk(dev, `umask 022; mkdir -p ${shq(cfg.backup_dir)}`);
        await dev.push(`${cfg.backup_dir}/gps.default.so`, cur, 0o644);
        log("installing the gps.default.so boot hook (original kept in backup_dir)");
        await pushVendorFiles(dev, fw, [{ dest: cfg.gps_lib, data: patched, mode: "0644" }], runService, log, { existing: true });
        gpsPatched = true;
      }
    }
    await removeVendorFiles(dev, fw, [...previous].filter((d) => !current.has(d)), runService, log);
    await publish(dev, index, new TextEncoder().encode(flat.index));
    await shOk(dev, `rm -f ${shq(pending)}`);
    return { plan, flat, gpsPatched };
  });
}

export interface FlatUninstallOpts {
  /** leave the gps.default.so boot hook in place (default: restore the backed-up original) */
  keepGps?: boolean;
  purge?: boolean;
  log?: (s: string) => void;
}

export interface FlatUninstallResult {
  removed: string[];
  gpsRestored: boolean;
}

/** Remove the flat /vendor files listed in flat.index and put the original gps.default.so back. */
export async function uninstallFlat(
  dev: Device,
  fw: FirmwareInfo,
  runService: ServiceRunner,
  opts: FlatUninstallOpts = {},
): Promise<FlatUninstallResult> {
  const log = opts.log ?? (() => {});
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg) throw new Error(`${fw.platform} does not use the flat /vendor layout`);
  return withMutation(dev, log, async () => {
    if (opts.purge && opts.keepGps) throw new Error("cannot purge the backup while keeping the GPS hook");
    const owned = await ownedFiles(dev, cfg);
    const stock = cfg.gps_md5_stock.toLowerCase();
    const digest = md5Hex(await dev.pull(cfg.gps_lib));
    let gpsRestored = false;
    if (digest !== stock) {
      if (digest !== cfg.gps_md5_patched.toLowerCase()) throw new Error("unknown GPS library; refusing removal");
      if (opts.keepGps) owned.delete(cfg.boot_so);
      else {
        const backup = await dev.pull(`${cfg.backup_dir}/gps.default.so`);
        if (md5Hex(backup) !== stock) throw new Error("GPS backup is not stock");
        await pushVendorFiles(dev, fw, [{ dest: cfg.gps_lib, data: backup, mode: "0644" }], runService, log, { existing: true });
        if (md5Hex(await dev.pull(cfg.gps_lib)) !== stock) throw new Error("GPS restoration not verified");
        gpsRestored = true;
        owned.add(cfg.boot_so);
      }
    }
    const removed = [...owned];
    await removeVendorFiles(dev, fw, removed, runService, log);
    for (const name of ["flat.index", "flat.pending"]) await shOk(dev, `rm -f ${shq(cfg.data_current + "/" + name)}`);
    if (opts.purge) await shOk(dev, `rm -rf ${shq(device.paths.data_root)}`);
    return { removed, gpsRestored };
  });
}
