// Install, update (= reinstall), "try" (RAM until reboot), uninstall.
// The same code runs in the web app and in `tg install` / `tg push`.
import type { Bundle } from "./bundle.ts";
import { device, devPath, STAGE_TGD, type FirmwareInfo } from "./contract.ts";
import { retrying, shq, shOk, sleep, type Device } from "./device.ts";
import { tgd, tgdOk, isHealthy, journal, start, status, suspect, type TgdStatus } from "./tgd.ts";
import { detectLegacy, removeLegacy } from "./legacy.ts";
import { configText, dirName } from "./manifest.ts";
import { makePlan, type Plan, type Selection } from "./plan.ts";
import { bootDenials, ensureEnforcing, ensurePermissive, uptime } from "./selinux.ts";
import { kv, sessionView, waitHealthy, type SessionProgress } from "./session.ts";

export type Step = "check" | "prepare" | "upload" | "commit" | "start" | "health" | "finish";

export interface InstallOpts {
  firmware: FirmwareInfo;
  /** "vendor" = real install; "ram" = tmpfs over /vendor/tinkerglass, gone after a reboot */
  target: "vendor" | "ram";
  log: (s: string) => void;
  step?: (s: Step) => void;
  progress?: (done: number, total: number) => void;
  healthTimeoutMs?: number;
  /** label for the device journal, e.g. "web 0.1.0" */
  client?: string;
  /** leave SELinux permissive afterwards (debugging: denials are only logged) */
  permissive?: boolean;
  /** the one-time natartos migration: look for natartos and its leftovers, remove them with a
   *  real install (the web app always; `tg` only with --replace-natartos) */
  replaceNatartos?: boolean;
  /** a running session was stopped (the stock UI is back and must settle before the mods
   *  start again); not called when the session switches to the new version in place */
  stopped?: () => void;
  /** the session start, polled once a second (steps "start" and "health") */
  session?: (p: SessionProgress) => void;
  /** the mods run (the loader's early report); tgd's health check, finalize, arming and the
   *  rollback decision still follow */
  running?: (s: TgdStatus) => void;
}

/** How the host runs sessions, the same in `tg` and the web app: as at boot (the stock UI's
 * domain, SELinux enforcing) unless `permissive`. */
export interface SessionOpts {
  firmware: FirmwareInfo;
  log: (s: string) => void;
  permissive?: boolean;
  healthTimeoutMs?: number;
  session?: (p: SessionProgress) => void;
  running?: (s: TgdStatus) => void;
}

export interface SessionResult {
  ok: boolean;
  status: TgdStatus | null;
  /** the boot domain's denials since the start; null: the kernel log was not readable */
  denials: string[] | null;
}

export interface InstallResult {
  ok: boolean;
  plan: Plan;
  status: TgdStatus | null;
  rolledBack: boolean;
  error?: string;
  suspect?: string | null;
}

/** The only directories host code creates: the upload area, before tgd is on
 *  the goggles. data_root and stage get the contract's data mode (the ADB shell
 *  has umask 000); tgd normalises data_root again with the rest of the tree
 *  (commit, every start), and removes the stage after a commit. */
export function stageScript(dirs: string[]): string {
  const m = device.tree.data.mode, root = shq(device.paths.data_root), stage = shq(device.paths.stage);
  return `umask 022; { [ -d ${root} ] || mkdir -m ${m} ${root}; } && rm -rf ${stage} && mkdir -m ${m} ${stage}` +
    (dirs.length ? ` && mkdir -p ${dirs.map(shq).join(" ")}` : "");
}

async function upload(dev: Device, plan: Plan, opts: InstallOpts): Promise<void> {
  const stage = device.paths.stage;
  const dirs = new Set<string>([`${stage}/files`]);
  for (const f of plan.files) dirs.add(`${stage}/files/${f.path}`.replace(/\/[^/]+$/, ""));
  await shOk(dev, stageScript([...dirs]));
  let done = 0;
  const total = plan.files.reduce((s, f) => s + f.data.length, 0);
  for (const f of plan.files) {
    await dev.push(`${stage}/files/${f.path}`, f.data, Number.parseInt(f.entry.mode, 8));
    done += f.data.length;
    opts.progress?.(done, total);
  }
  await dev.push(`${stage}/${device.files.index}`, new TextEncoder().encode(plan.index), 0o644);
  await shOk(dev, `chmod 755 ${shq(STAGE_TGD)}`);
}

/** Write default config files for mods that have none yet (never overwrites). */
async function defaultConfigs(dev: Device, plan: Plan): Promise<void> {
  for (const m of plan.mods) {
    if (!m.manifest.config) continue;
    const p = devPath("config", `${m.manifest.id}.conf`);
    const has = await dev.sh(`[ -f ${shq(p)} ]`);
    if (has.code === 0) continue;
    await dev.push(p, new TextEncoder().encode(configText(m.manifest, {})), 0o644);
  }
}

/** Log the boot domain's SELinux denials since uptime `sinceS`: refused calls under enforcing,
 * calls a boot would refuse under permissive. */
export async function reportBootDenials(dev: Device, fw: FirmwareInfo, sinceS: number, log: (s: string) => void): Promise<string[] | null> {
  const d = await bootDenials(dev, fw, device.init.session_domain, sinceS).catch((e: Error) => {
    log(`SELinux denials unknown: ${e.message}`);
    return null;
  });
  if (!d) return null;
  if (d.length) {
    log(`SELinux denials in the boot domain since the start (refused, or refused at boot), ${d.length}:`);
    for (const x of d) log(`  ${x}`);
  } else log("no SELinux denials in the boot domain since the start");
  return d;
}

export async function install(dev: Device, bundle: Bundle, sel: Selection, opts: InstallOpts): Promise<InstallResult> {
  const { log } = opts;
  const ram = opts.target === "ram";
  opts.step?.("check");
  await ensurePermissive(dev, opts.firmware, log);
  const legacy = opts.replaceNatartos ? await detectLegacy(dev) : null;
  // natartos never starts by itself (no init script); a running one was started from a shell
  if (legacy?.running) throw new Error("natartos is running on the goggles; restart them, then try again");
  // boot start only where the contract knows a boot trigger; the rc itself is
  // installed either way and is inert until `tgd arm`
  const bootStart = sel.bootStart && !ram && opts.firmware.bootStart;
  if (sel.bootStart && !ram && !opts.firmware.bootStart)
    log(`this firmware has no known boot trigger (${opts.firmware.bootStartNote ?? "untested"}); installing without boot start`);
  if (ram && sel.bootStart) log("a RAM install cannot start at boot; installing without boot start");
  const plan = await makePlan(bundle, { ...sel, bootStart }, opts.firmware.version);
  for (const w of plan.warnings) log(`warning: ${w}`);
  const before = await status(dev);

  opts.step?.("prepare");
  // a real install replaces natartos; a RAM try leaves /vendor alone (inactive files are harmless)
  if (legacy && (legacy.present || legacy.leftovers) && !ram) await removeLegacy(dev, log);
  // A running session switches to the new version after the commit, without the stock UI in
  // between (which tgd would have to let settle for ui_settle_s before starting the mods). Not
  // when the install moves between RAM and /vendor (the commit stops the session then), nor
  // when tgd itself changes: the running tgd stays until the next start.
  const switching = before?.session.running ? await canSwitch(dev, before, plan, ram, log) : false;
  // otherwise stop it now, not after the upload: the stock UI this brings back settles meanwhile
  if (before?.session.running && !switching) {
    log("stopping the running session…");
    await retrying(dev, () => tgdOk(dev, "stop"), 4, log);
    opts.stopped?.();
  }

  opts.step?.("upload");
  log(`uploading ${plan.files.length} files…`);
  await upload(dev, plan, opts);

  opts.step?.("commit");
  log(ram ? "installing into RAM…" : "installing (atomic swap, /vendor read-only afterwards)…");
  const commit = await tgd(dev, `commit ${shq(device.paths.stage)}${ram ? " --ram" : ""}`, STAGE_TGD);
  if (!commit.ok) throw new Error(`install failed: ${commit.error}`);
  const previous = typeof commit.previous === "string" ? commit.previous : null;
  await defaultConfigs(dev, plan);
  await journal(dev, `${ram ? "RAM install" : "install"} ${plan.dir} (${plan.mods.map((m) => m.manifest.id).join(",")}) by ${opts.client ?? "host"}`);

  opts.step?.("start");
  const t0 = await uptime(dev).catch(() => 0);
  const oldUi = sessionView(before).ui ?? undefined;
  let switched = switching && await requestSwitch(dev, log);
  if (!switched) {
    if (switching) { await retrying(dev, () => tgdOk(dev, "stop"), 4, log); opts.stopped?.(); }
    log("starting…");
    // the session runs as at boot: enforcing again right after tgd is in the boot domain
    await retrying(dev, () => start(dev, log, opts.permissive ? undefined : opts.firmware), 4, log);
  } else if (!opts.permissive) await ensureEnforcing(dev, opts.firmware, log);

  opts.step?.("health");
  log(`waiting for the health check (${device.limits.health_check_s} s after the UI started)…`);
  const after = await waitHealthy(dev, {
    log, timeoutMs: opts.healthTimeoutMs, progress: opts.session, running: opts.running,
    notUi: switched ? oldUi : undefined,
  });
  await reportBootDenials(dev, opts.firmware, t0, log);

  opts.step?.("finish");
  if (isHealthy(after)) {
    if (previous && !ram) {
      await retrying(dev, () => tgdOk(dev, "finalize"), 4, log);
      log(`removed the previous version ${previous}`);
    }
    log(`${plan.dir} is running and healthy`);
    // the rc is in place; arming is what plants the trigger for the next boot
    if (!ram) {
      // arming resets the attempt ladder: say so when it had paused boot start
      if (plan.bootStart && before?.armed && before.attempts >= before.attempts_max)
        log(`boot start had paused after ${before.attempts} starts that never became healthy; this install arms it again`);
      await ensurePermissive(dev, opts.firmware);   // /cache writes from the shell, as before the session
      const r = await tgd(dev, plan.bootStart ? "arm" : "disarm");
      log(r.ok
        ? plan.bootStart ? "boot start armed: the next normal boot starts the platform" : "boot start off"
        : `boot start unchanged: ${r.error}`);
    }
    await afterSession(dev, opts);
    return { ok: true, plan, status: await status(dev), rolledBack: false };
  }

  const who = suspect(after);
  const error = `the new version did not become healthy${who ? ` (suspect: ${who})` : ""}`;
  log(error);
  await ensurePermissive(dev, opts.firmware, log).catch(() => {});
  log("SELinux stays permissive after the failed start, so nothing more is refused while you look");
  let rolledBack = false;
  if (previous && !ram) {
    log(`rolling back to ${previous}…`);
    await retrying(dev, () => tgdOk(dev, "stop"), 4, log).catch(() => {});
    const rb = await tgd(dev, "rollback");
    if (rb.ok) {
      rolledBack = true;
      await retrying(dev, () => start(dev, log), 4, log).catch(() => {});
    } else log(`rollback failed: ${rb.error}`);
  }
  return { ok: false, plan, status: await status(dev).catch(() => null), rolledBack, error, suspect: who };
}

/** Whether a running session can switch to `plan` in place (see install). */
async function canSwitch(dev: Device, before: TgdStatus, plan: Plan, ram: boolean, log: (s: string) => void): Promise<boolean> {
  if (!!before.ram !== ram) return false;
  const tgdFile = plan.files.find((f) => f.path === device.files.tgd);
  const pid = kv(before.session.info).tgd;
  if (!tgdFile || !pid) return false;
  const r = await dev.sh(`sha256sum /proc/${pid}/exe 2>/dev/null`);
  const same = r.out.split(/\s/)[0] === tgdFile.entry.sha256;
  if (!same) log("tgd itself changes: the session restarts");
  return same;
}

/** Ask the running tgd to switch to the installed version; false when it does not take the
 *  request (a tgd from before switch.req). */
async function requestSwitch(dev: Device, log: (s: string) => void): Promise<boolean> {
  log("switching the running session to the new version…");
  const req = devPath("run", device.files.switch_req);
  await dev.sh(`echo switch > ${shq(req)}`);
  for (let i = 0; i < 20; i++) {
    await sleep(100);
    if ((await dev.sh(`[ -e ${shq(req)} ]`)).code !== 0) return true;
  }
  await dev.sh(`rm -f ${shq(req)}`);
  log("the running tgd does not know the switch: the session restarts");
  return false;
}

/** The end of every host operation: SELinux enforcing again, as after a boot, unless the
 * caller asked to keep it permissive. */
async function afterSession(dev: Device, o: { firmware: FirmwareInfo; log: (s: string) => void; permissive?: boolean }) {
  if (o.permissive) { o.log("SELinux stays permissive: nothing is refused, denials are only logged"); return; }
  await ensureEnforcing(dev, o.firmware, o.log);
}

export async function uninstall(dev: Device, purge: boolean, fw: FirmwareInfo, log: (s: string) => void, permissive = false): Promise<void> {
  await ensurePermissive(dev, fw, log);
  const s = await status(dev);
  if (!s) { log("nothing installed"); return; }
  log(purge ? "removing tinkerglass, its settings and data…" : "removing tinkerglass (settings and data are kept)…");
  const r = await tgdOk(dev, `uninstall${purge ? " --purge" : ""}`);
  log(`removed${r.ram ? " (including the RAM try)" : ""}; the stock UI is running`);
  await afterSession(dev, { firmware: fw, log, permissive });
}

/** Change mod settings; with `restart`, restart the session so the UI picks them up. */
export async function writeConfig(dev: Device, mod: string, text: string, restart: SessionOpts | null): Promise<SessionResult | null> {
  await dev.push(devPath("config", `${mod}.conf`), new TextEncoder().encode(text), 0o644);
  await journal(dev, `config ${mod} changed`);
  return restart ? startSession(dev, restart) : null;
}

/** Upload a user-data file (e.g. a background picture) for a mod. */
export async function writeData(dev: Device, mod: string, file: string, data: Uint8Array): Promise<void> {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(file)) throw new Error("bad file name");
  await dev.push(devPath("data", `${dirName(mod)}/${file}`), data, 0o644);
}

/** A tgd command the ADB shell may only run while SELinux is permissive: writes to /cache
 * (cache_file: boot start, kill switch) or a /vendor remount (rollback). Enforcing again
 * afterwards unless `permissive`. */
export async function privileged(dev: Device, args: string, o: { firmware: FirmwareInfo; log: (s: string) => void; permissive?: boolean }) {
  await ensurePermissive(dev, o.firmware);
  try {
    return await tgdOk(dev, args);
  } finally {
    if (!o.permissive) await ensureEnforcing(dev, o.firmware);
  }
}

/** Boot start on (plant the trigger; also re-arms after boot start paused itself) or off. */
export const setBootStart = (dev: Device, on: boolean, o: Omit<SessionOpts, "healthTimeoutMs">) =>
  privileged(dev, on ? "arm" : "disarm", o);

/** Kill switch: on stops the session first; off plants the trigger again if armed. */
export async function setSafeMode(dev: Device, on: boolean, o: Omit<SessionOpts, "healthTimeoutMs">) {
  if (on) await tgd(dev, "stop");
  return privileged(dev, `safe ${on ? "on" : "off"}`, o);
}

/** `status`, also for an install from before the data tree was relabelled for enforcing (its
 * files then can't be read from the ADB shell): one retry under permissive. */
export async function readStatus(dev: Device, fw: FirmwareInfo, log: (s: string) => void): Promise<TgdStatus | null> {
  try { return await status(dev); } catch (e) {
    if (!(await ensurePermissive(dev, fw).catch(() => false))) throw e;
    log("could not read tinkerglass's state under enforcing (an older install?); SELinux is permissive now, the next start relabels and switches back");
    return status(dev);
  }
}

/** (Re)start the session as at boot: tgd in the stock UI's domain, SELinux enforcing again
 * right after the switch into it (unless `permissive`); wait for health and list the boot
 * domain's denials. */
export async function startSession(dev: Device, o: SessionOpts): Promise<SessionResult> {
  const { log } = o;
  if (o.permissive) await ensurePermissive(dev, o.firmware, log);
  log("starting the mods…");
  await retrying(dev, () => tgdOk(dev, "stop"), 4, log).catch(() => {});
  const t0 = await uptime(dev).catch(() => 0);
  await retrying(dev, () => start(dev, log, o.permissive ? undefined : o.firmware), 4, log);
  const s = await waitHealthy(dev, { log, timeoutMs: o.healthTimeoutMs, progress: o.session, running: o.running });
  const denials = await reportBootDenials(dev, o.firmware, t0, log);
  if (o.permissive) log("SELinux stays permissive: nothing is refused, denials are only logged");
  return { ok: isHealthy(s), status: s, denials };
}

/** Apply changed settings: a running session reloads its UI (what the goggles' settings app
 * does: no stock UI in between, so no settle wait for it), anything else starts a session.
 * Waits for health like a start. */
export async function reloadSession(dev: Device, o: SessionOpts): Promise<SessionResult> {
  const s = await status(dev);
  const ui = sessionView(s).ui;
  if (!s?.session.running || !ui) return startSession(dev, o);
  const { log } = o;
  log("reloading the mods…");
  const t0 = await uptime(dev).catch(() => 0);
  await shOk(dev, `echo host > ${shq(devPath("run", device.files.reload_req))}`);
  const after = await waitHealthy(dev, { log, timeoutMs: o.healthTimeoutMs, progress: o.session, running: o.running, notUi: ui });
  const denials = await reportBootDenials(dev, o.firmware, t0, log);
  return { ok: isHealthy(after) && sessionView(after).ui !== ui, status: after, denials };
}
