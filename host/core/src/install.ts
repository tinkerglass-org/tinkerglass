// Install, update (= reinstall), uninstall, and the session's start, stop and boot start. The same code runs in the web app and in `tg`, over either transport of
// the control protocol (goggles.ts): every change is a request core.link answers by running tgd
// (link.ts), so an update works over the tinkerglass USB mode without ADB as well.
//
// The phases of an install (`Step`): check, prepare, upload (into a stage in the goggles' temp
// folder), commit (the stage's own tgd writes /vendor: the one dangerous write, `writing` in the
// progress lines), start (the running session switches in place; its tgd hands over to the new one
// when tgd changed), health, finish (settle, or revert to the previous version).
//
// This is the versioned layout (Goggles 3 and N3); hosts come here through backend.ts.
import { checkRuntimeLayout, requireBundleFor, type Bundle } from "./bundle.ts";
import { failedStarts } from "./bootstart.ts";
import type { FirmwareInfo } from "./contract.ts";
import { device, firmware } from "./contract.ts";
import { sleep } from "./device.ts";
import type { LinkGoggles } from "./goggles.ts";
import { BootMode as LinkBootMode, Code, LinkError, UsbAction, type OnProgress, type UsbState } from "./link.ts";
import { fromLink, isHealthy, suspect, type TgdStatus } from "./tgd.ts";
import { makePlan, resolveSelection, type Plan, type Selection } from "./plan.ts";
import { assertNoOtherMods } from "./other-mods.ts";
import { readUnitPolicy } from "./permissive.ts";
import { RuntimeRefusal } from "./selinux.ts";
import { UsbHeld } from "./usb.ts";
import { sessionView, waitHealthy, type SessionProgress } from "./session.ts";

export type Step = "check" | "prepare" | "upload" | "commit" | "start" | "health" | "finish";

/** A new link after the one in use went (a stop over the USB link ends it with the session; the
 *  USB switch ends an ADB connection; a cable can drop). The web app falls back to ADB with its
 *  own server here when the USB link does not come back. `ended`: this host stopped the session,
 *  so the USB link has no server until the next start (connect over ADB at once). */
export type Reconnect = (o?: { ended?: boolean }) => Promise<LinkGoggles>;

export interface SessionOpts {
  log: (s: string) => void;
  /** Keep a manual launch tied to the firmware selected by the backend. */
  firmware?: FirmwareInfo;
  healthTimeoutMs?: number;
  /** how long a session may take to run the version a switch asked for (tests) */
  switchTimeoutMs?: number;
  /** how long to look for the goggles again after the link went (tests) */
  relinkTimeoutMs?: number;
  /** how long the link may stay after the goggles accepted a stop (tests) */
  linkEndTimeoutMs?: number;
  session?: (p: SessionProgress) => void;
  running?: (s: TgdStatus) => void;
  /** tgd's log lines while a change runs; `writing`: /vendor or the boot trigger is being written */
  detail?: OnProgress;
  reconnect?: Reconnect;
  /** the link in use changed (after `reconnect`) */
  reconnected?: (g: LinkGoggles) => void;
}

export interface InstallOpts extends SessionOpts {
  firmware: FirmwareInfo;
  step?: (s: Step) => void;
  /** bytes uploaded so far */
  progress?: (done: number, total: number) => void;
  /** label for the device journal, e.g. "web 0.1.0" */
  client?: string;
  /** Recheck a confirmed installed snapshot before changing device state. */
  preflight?: () => Promise<void>;
  /** a running session was stopped (the stock UI is back and must settle before the mods
   *  start again); not called when the session switches to the new version in place */
  stopped?: () => void;
  /** the commit request returned: neither /vendor nor the boot trigger is being written any more
   *  (the USB switch, the start and the health check follow, none of them a write) */
  written?: () => void;
  /** asked right before the install arms boot start (after the health check): false when the
   *  user turned it off meanwhile */
  bootStartWanted?: () => boolean;
  /** over ADB: put the goggles into the tinkerglass USB mode after the commit (the switch ends
   *  the ADB connection: needs `reconnect`) */
  usbSwitch?: boolean;
  /** the commit step's line in the log; default "installing: writing /vendor" */
  writeNote?: string;
  /** called after the commit and its journal entry, before the USB switch and start (a layout's
   *  post-commit step, e.g. default settings for a first install) */
  onCommitted?: (g: LinkGoggles, plan: Plan, o: InstallOpts) => Promise<void>;
}

export interface SessionResult {
  ok: boolean;
  status: TgdStatus | null;
}

export interface InstallResult {
  ok: boolean;
  plan: Plan;
  status: TgdStatus | null;
  rolledBack: boolean;
  error?: string;
  /** the rollback failed or left /vendor writable (also part of error) */
  rollbackError?: string;
  /** what the user has to do, as nothing runs or that is not known (also part of error) */
  todo?: string;
  /** set when the health check failed (null: no suspect); absent when a later step failed */
  suspect?: string | null;
}

const STOP_POLL_MS = 500;
const STOPPED = "stopped; the stock UI comes back";
/** The goggles are there and only the link went: another program lets go of them, adb starts its server, a cable comes back. */
const RELINK_MS = 30_000;

/** The link in use, replaced when it goes (`reconnect`). */
export class Conn {
  g: LinkGoggles;
  /** the link ended after the goggles accepted a stop that ends it */
  ended = false;
  /** the last `reach` found no link in its time */
  expired = false;
  private readonly o: SessionOpts;
  constructor(g: LinkGoggles, o: SessionOpts) { this.g = g; this.o = o; }

  /** A new link: the old one went, or ends now. */
  async relink(why: string, ended = false): Promise<LinkGoggles> {
    if (!this.o.reconnect) throw new Error(`${why}: the link to the goggles ended and there is no way to reconnect`);
    await this.g.link.close().catch(() => {});
    this.g = await this.o.reconnect(ended ? { ended } : undefined);
    this.o.reconnected?.(this.g);
    return this.g;
  }

  /** No link now: it was lost, or closed for one that did not come. */
  get down(): boolean { return !!this.g.link.lost || this.g.link.isClosed; }

  /** The current link, a new one when it was lost. */
  async live(): Promise<LinkGoggles> {
    return this.down ? this.relink("the link was lost") : this.g;
  }

  /** As `live`, but it goes on trying: for the steps that must not leave the goggles without mods. `ended`: the link ends now. */
  async reach(why = "the link was lost", ended = false): Promise<LinkGoggles> {
    const end = Date.now() + (this.o.relinkTimeoutMs ?? RELINK_MS);
    this.expired = false;
    for (let said = ""; ;) {
      try { return ended || this.down ? await this.relink(why, ended) : this.g; } catch (e) {
        this.expired = Date.now() >= end;
        if (!this.o.reconnect || e instanceof RuntimeRefusal || this.expired) throw e;
        const now = `no link to the goggles yet: ${(e as Error).message}`;
        if (now !== said) this.o.log(said = now);
        await sleep(1000);
      }
    }
  }

  async status(): Promise<TgdStatus | null> { return (await this.live()).status(); }

  /** Stop the session; over the USB link that ends the link (Code.ENDING: only accepted): wait
   *  until it went, reconnect (the web app: over ADB) and check that the session stopped. */
  async stop(log: (s: string) => void): Promise<string> {
    const d = await (await this.reach()).link.stop(this.o.detail);
    if (!d.ending) return d.message;
    log("the mods stop, and with them the USB link; reconnecting…");
    this.ended = await linkGone(this.g, this.o.linkEndTimeoutMs ?? device.limits.ui_settle_s * 1000 + 15_000);
    await this.reach("stop", true);
    // the server answered before tgd's stop ended: the session may report running a moment longer
    const end = Date.now() + 2 * device.limits.stop_timeout_ms;
    for (;;) {
      const st = await this.status();
      if (!st) throw new Error("the stop could not be confirmed: the goggles report no installed version");
      if (!st.session.running) return STOPPED;
      if (Date.now() >= end) throw new Error("the session did not stop (see tg logs, or the Logs tab)");
      await sleep(STOP_POLL_MS);
    }
  }
}

/** Stop the mods, and come back once they have: what follows at once (a start) would otherwise meet the old session's link, which
 *  ends with it. Without ADB nothing answers then, and the link's end is the sign: tgd ends it first, then the rest. ADB gets two
 *  seconds, as a server of its own that just started lists no device yet. */
export async function stopSession(g: LinkGoggles, o: SessionOpts): Promise<string> {
  const c = new Conn(g, { relinkTimeoutMs: 2000, ...o });
  try { return await c.stop(o.log); } catch (e) {
    if (e instanceof RuntimeRefusal || !c.down || !c.ended) throw e;   // a link that stayed was closed here: that says nothing
    return STOPPED;
  }
}

/** What to type when an update ends without a link: then nothing here can start a version or go back to one. */
const adrift = (dir: string, previous: string | undefined) =>
  `no link to the goggles, so ${dir} is installed but may not run. Connect them again, then \`tg start\`${previous ? `, or \`tg rollback\` and \`tg start\` for ${previous}` : ""} (in the app: Reconnect, then Start)`;

function missingStatus(e: unknown): null {
  if (e instanceof RuntimeRefusal) throw e;
  return null;
}

/** The status once the session that was just started says what it runs: a start answers before it does. `mayBeOff`: none may run. */
async function startedStatus(c: Conn, ms = 10_000, mayBeOff = false): Promise<TgdStatus | null> {
  for (const end = Date.now() + ms; ; await sleep(STOP_POLL_MS)) {
    const s = await c.status().catch(missingStatus);
    if (s?.session.info?.dir || mayBeOff && s && !s.session.running || Date.now() >= end) return s;
  }
}

/** Resolves once the link went: true, or false after `ms`. */
async function linkGone(g: LinkGoggles, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!g.link.lost && Date.now() < end) {
    await g.link.status(2000).catch(() => {});
    if (!g.link.lost) await sleep(300);
  }
  return !!g.link.lost;
}

/** Whether the session comes to run `dir` within the time a switch it took may need: the old UI's
 *  settle time, unless that UI is past it (`settled`), then its stop and the new one's start. */
async function runsDir(c: Conn, dir: string, settled: boolean, o: SessionOpts): Promise<boolean> {
  const end = Date.now() + (o.switchTimeoutMs ?? (settled ? 0 : device.limits.ui_settle_s * 1000) + 15_000);
  for (;;) {
    if ((await c.status().catch(missingStatus))?.session.info?.dir === dir) return true;
    if (Date.now() >= end) return false;
    await sleep(1000);
  }
}

/** Upload the plan into a new stage; returns its device path. */
async function upload(g: LinkGoggles, plan: Plan, opts: InstallOpts): Promise<string> {
  const stage = await g.link.newStage();
  opts.log(`upload stage: ${stage}`);
  const total = plan.files.reduce((s, f) => s + f.data.length, 0);
  const t0 = Date.now();
  let done = 0;
  try {
    for (const f of plan.files) {
      const base = done;
      await g.link.writeFile(`${stage}/files/${f.path}`, f.data, (n) => opts.progress?.(base + n, total));
      done += f.data.length;
    }
    await g.link.writeFile(`${stage}/${device.files.index}`, new TextEncoder().encode(plan.index));
  } catch (e) {
    try { await g.link.discard(stage); }
    catch (d) {
      opts.log(`warning: the unused upload stage ${stage} could not be removed (${(d as Error).message}); it is cleared at the next boot`);
    }
    throw e;
  }
  const s = (Date.now() - t0) / 1000;
  opts.log(`uploaded ${plan.files.length} files, ${Math.round(total / 1024)} KB in ${s.toFixed(1)} s (${Math.round(total / 1024 / Math.max(s, 0.001))} KB/s over ${g.via})`);
  return stage;
}

/** The USB mode as one line (the answers to a switch are logged once each). */
const usbText = (u: UsbState) => `${u.enabled ? "on" : "off"} at boot start, ${u.active ? "active" : "not active"} now (sys.usb.config ${u.config || "?"})${u.switching ? ", switching" : ""}`;

/** Another program that has them in two tries in a row keeps them (an adb server takes them as they come back). */
const HELD_TRIES = 2;

/** How a host switches the goggles into the tinkerglass USB mode, the same in `tg` and the web
 * app (over ADB: the switch ends the ADB connection). core.link has init run the switch; `reconnect`
 * is polled until the goggles answer in the new mode. When the mode cannot be confirmed in time
 * this warns and carries on with what answers (ADB in DJI's mode). A session started from the
 * shell dies with adbd (the same cgroup): a running one is started again here. */
export async function enterUsbMode(g: LinkGoggles, o: SessionOpts): Promise<LinkGoggles> {
  const { log } = o;
  const c = new Conn(g, o);
  const wasRunning = !!(await g.status().catch(() => null))?.session.running;
  try {
    const u = await g.link.usb(UsbAction.SWITCH, o.detail);
    log(`USB switch: ${u.message || usbText(u)}`);
    if (!u.switching) return g;
  } catch (e) {
    // the link may go as the switch takes effect (it ends the ADB connection): a refusal leaves it
    if (!g.link.lost) {
      log(`USB mode not switched: ${(e as Error).message}`);
      return g;
    }
    log(`the link went with the USB switch request (${(e as Error).message})`);
  }
  log("switching USB to the tinkerglass mode; ADB drops for a few seconds…");
  await g.link.close().catch(() => {});
  await sleep(5000);
  let confirmed = false, last = "", held = 0;
  for (let i = 0; i < 30 && !confirmed; i++) {
    try {
      const n = await c.relink("USB switch");
      const t = usbText(await n.link.usb());
      if (t !== last) log(`USB mode: ${t}`);
      last = t;
      confirmed = (await n.link.usb()).active;
      held = 0;
    } catch (e) {
      held = e instanceof UsbHeld ? held + 1 : 0;
      if (held === HELD_TRIES) throw e;
      const t = `waiting for the goggles in the new mode: ${(e as Error).message}`;
      if (t !== last) log(t);
      last = t;
    }
    if (!confirmed) await sleep(1500);
  }
  if (!confirmed) {
    log("warning: the tinkerglass USB mode could not be confirmed; carrying on over ADB (PC apps need it: restart the goggles with boot start on)");
    if (c.g === g || c.g.link.lost) await c.relink("USB switch");
  } else log("in the tinkerglass USB mode");
  if (wasRunning && !(await c.status().catch(() => null))?.session.running) {
    log("the switch ended the session started from this shell; starting it again");
    await startSession(c.g, { ...o, reconnected: (n) => { c.g = n; o.reconnected?.(n); } });
  }
  return c.g;
}

/** An install's note when init still runs the previous USB rules (tgd's usb.restart). */
const USB_RESTART = "the goggles still run the previous USB rules: restart them once to use the tinkerglass USB mode";

/** Installed, the mode enabled and not active, no restart pending, over ADB: the USB switch
 * applies. */
export const usbSwitchWanted = (g: LinkGoggles, s: TgdStatus | null) =>
  g.via === "adb" && !!s?.installed && s.usb.enabled && !s.usb.active && !s.usb.restart;

/** `enterUsbMode` when `usbSwitchWanted` (any start of the mods from a host goes through this, in
 * `tg` and the web app, before the session starts: nothing to kill then); else `g` unchanged. */
export async function maybeEnterUsbMode(g: LinkGoggles, o: SessionOpts): Promise<LinkGoggles> {
  return usbSwitchWanted(g, await g.status().catch(() => null)) ? enterUsbMode(g, o) : g;
}

/** Whether a running session can switch to the new version in place: a supervisor from this
 *  release on (it reports its version, and hands over to a changed tgd itself). */
export const canSwitch = (s: TgdStatus | null) => !!s?.session.running && !!s.session.info?.tgdVersion;

/** Whether start at power-on was turned off between `before` and `now`, here or by another client: an
 *  install must not turn it on again. */
export function bootTurnedOff(before: TgdStatus | null, now: TgdStatus | null, opts: Pick<InstallOpts, "bootStartWanted">): boolean {
  return opts.bootStartWanted?.() === false || !!before?.armed && !now?.armed;
}

// The public status() maps a clean first install to null. The raw report
// still has the build and boot state, including a possible orphaned trigger.
async function manualG2Status(g: LinkGoggles, fw: FirmwareInfo): Promise<TgdStatus> {
  const { tgdStatus } = await g.link.status();
  if (!tgdStatus) throw new Error("missing G2 install status");
  const st = fromLink(tgdStatus);
  if (!fw.build || fw.status !== "supported" || !fw.platformSupported ||
      st.build.current.split("|")[0].trim() !== fw.build)
    throw new Error("G2 build does not match the selected manual installation");
  if (st.armed !== false || st.boot_trigger !== false)
    throw new Error("G2 manual installation requires confirmed boot start off and no active trigger");
  if (st.index_error || (st.installed && !st.dir))
    throw new Error("G2 current version is unreadable, cannot establish a rollback target");
  return st;
}

function manualFirmware(g: LinkGoggles, o: SessionOpts) {
  const fw = o.firmware ?? g.firmware;
  return fw?.platform === firmware.g2.platform && !fw.bootStart ? fw : undefined;
}

async function launchTarget(g: LinkGoggles, fw: FirmwareInfo) {
  const s = await manualG2Status(g, fw);
  if (!s.installed || !s.dir) throw new Error("G2 has no selected installation to start");
  if (s.build.installed && s.build.installed !== s.build.current)
    throw new Error("G2 firmware changed since installation");
  return s;
}

// A reconnect can return a healthy session for a different selection.
function launchHealthy(s: TgdStatus | null, fw: FirmwareInfo | undefined, dir?: string) {
  if (!isHealthy(s)) return false;
  if (!fw) return true;
  return !!s && !!dir && s.dir === dir && s.session.info?.dir === dir && s.session.info.uiPid > 0 &&
    (!s.build.installed || s.build.installed === s.build.current) &&
    s.build.current.split("|")[0].trim() === fw.build && s.armed === false && s.boot_trigger === false;
}

export async function install(g0: LinkGoggles, bundle: Bundle, sel: Selection, opts: InstallOpts): Promise<InstallResult> {
  const { log } = opts;
  const c = new Conn(g0, opts);
  const manualG2 = opts.firmware.platform === firmware.g2.platform && !opts.firmware.bootStart;
  opts.step?.("check");
  // boot start only where the contract knows a boot trigger; the rc itself is
  // installed either way and is inert until armed
  const bootStart = sel.bootStart && opts.firmware.bootStart;
  if (sel.bootStart && !opts.firmware.bootStart)
    log(manualG2 ? "manual G2 install, leaving start at power-on off"
      : `this firmware has no known boot trigger (${opts.firmware.bootStartNote ?? "untested"}); installing without boot start`);
  // refuse wrong-platform bundles and incompatible mods before touching the goggles
  requireBundleFor(bundle, opts.firmware.platform);
  checkRuntimeLayout(opts.firmware.platform, bundle.files);
  resolveSelection(bundle, sel.mods, opts.firmware.version, opts.firmware.platform);
  // this unit's own policy, patched: what makes it permissive at power-on
  const policy = opts.firmware.policy ? (await readUnitPolicy(c.g.device())).patched : undefined;
  const plan = await makePlan(bundle, { ...sel, bootStart }, opts.firmware.version, opts.firmware.platform, policy);
  if (opts.firmware.version === null && plan.mods.some((mod) => mod.manifest.schema === 3))
    throw new Error("cannot install schema 3 mods without a known firmware version");
  for (const w of plan.warnings) log(`warning: ${w}`);
  if (manualG2 && opts.preflight) await manualG2Status(c.g, opts.firmware);
  await opts.preflight?.();
  await assertNoOtherMods(c.g.device());
  const before = manualG2 ? await manualG2Status(c.g, opts.firmware) : await c.status();

  opts.step?.("prepare");
  // A running session switches to the new version after the commit, without the stock UI in
  // between (which tgd would have to let settle for ui_settle_s before starting the mods). The
  // USB switch (below) ends sessions started from the shell, so with it the session stops here.
  const wantUsb = !!opts.usbSwitch && c.g.via === "adb" && !!before?.usb.enabled && !before.usb.active && !before.usb.restart;
  if (opts.usbSwitch && before?.usb.restart) log(USB_RESTART);
  const switching = canSwitch(before) && !wantUsb;
  if (before?.session.running && !switching) {
    log(!before.session.info?.tgdVersion ? "the running tgd is from before in-place updates: stopping the session…"
      : "stopping the running session…");
    await c.stop(log);
    opts.stopped?.();
  }

  opts.step?.("upload");
  log(`uploading ${plan.files.length} files…`);
  const stage = await upload(c.g, plan, opts);
  if (manualG2) {
    try {
      const now = await manualG2Status(c.g, opts.firmware);
      if (now.dir !== before?.dir) throw new Error("G2 current version changed during upload");
    } catch (e) {
      // No commit request has been made. Discard only our stage on this link.
      if (!c.g.link.lost) await c.g.link.discard(stage).catch(() => log("unused G2 upload stage could not be discarded"));
      throw e;
    }
  }

  opts.step?.("commit");
  log(`${opts.writeNote ?? "installing: writing /vendor"} (do not switch the goggles off until this step ends)…`);
  const commit = await c.g.link.commit(stage, opts.detail);
  if (!commit.committed) throw new Error(`install failed: ${commit.message}`);
  const { dir, installId, previous } = commit.committed;
  if (commit.code !== Code.OK) {
    const error = `${commit.message}; not starting, settling or reverting it`;
    log(error);
    return { ok: false, plan, status: await c.status().catch(() => null), rolledBack: false, error };
  }
  if (manualG2) {
    if (dir !== plan.dir || !/^[0-9a-f]{32}$/.test(installId))
      throw new Error("G2 commit receipt mismatch, stopped before launch");
    const current = await manualG2Status(c.g, opts.firmware);
    if (current.dir !== dir) throw new Error("G2 committed version not current, stopped before launch");
  }
  opts.written?.();
  log(commit.message);
  // from here on the new version is current and may not run yet: every way out starts it, goes back, or says what to type
  await c.g.link.journal(`install ${plan.dir} (${plan.mods.map((m) => m.manifest.id).join(",")}) by ${opts.client ?? "host"}`)
    .catch((e: Error) => log(`journal: ${e.message}`));
  if (opts.onCommitted) await opts.onCommitted(c.g, plan, opts);

  // PC apps need the tinkerglass USB mode, which a boot start enters by itself; a host install
  // over ADB enters it here: the new files are in place and no session runs yet. A first install
  // has no setting before the commit (the mode is on by default): read it now.
  if (before ? wantUsb : opts.usbSwitch && usbSwitchWanted(c.g, await c.status().catch(() => null)))
    await enterUsbMode(c.g, { ...opts, reconnected: (n) => { c.g = n; opts.reconnected?.(n); } })
      .then((n) => { c.g = n; }, (e: Error) => {
        if (e instanceof UsbHeld) throw new UsbHeld(`${e.message}\n${adrift(plan.dir, previous)}`);   // hosts offer to end that program
        log(`USB mode: ${e.message}`);
      });

  opts.step?.("start");
  const oldUi = sessionView(before).ui ?? undefined;
  let switched = false, failed = "";
  if (switching) {
    log("switching the running session to the new version…");
    try {
      await c.g.link.switchVersion();
      // answered is not done: a tgd from before it handed a version of another SDK to that version's
      // tgd refuses it and keeps its own running, and nothing but the session's directory tells
      switched = await runsDir(c, plan.dir, isHealthy(before), opts);
      if (!switched) log("the running session kept its version; restarting it");
    } catch (e) {
      // the switch restarts core.link, so the link may go with a switch the session took, or with
      // a cable that dropped before the request arrived
      if (c.g.link.lost) switched = await runsDir(c, plan.dir, isHealthy(before), opts);
      if (!switched) log(`the running session did not switch (${(e as Error).message}); restarting it`);
    }
  }
  if (!switched) {
    // twice when the link went meanwhile and was not already looked for in vain: then by what the goggles say is running
    for (let again = false; ; again = true) {
      let step = "reconnect";
      try {
        if (again) await c.reach();
        const now = again ? (await startedStatus(c, 5000, true))?.session : undefined;   // one that just started says what it runs a moment later
        step = "stop";
        if (again ? now?.info && now.info.dir !== plan.dir : switching) await c.stop(log).finally(() => opts.stopped?.());
        step = "start";
        if (!now?.running || now.info && now.info.dir !== plan.dir) {
          log("starting…");
          log(await (await c.reach()).link.start(opts.detail));
        }
        failed = "";
        break;
      } catch (e) {
        log(failed = `${step}: ${(e as Error).message}`);
        if (!c.down) {
          // the health check tells whether it runs all the same; if not, there is a version to go back to
          if (!previous) throw e;
          break;
        }
        if (!again && !c.expired && !(e instanceof RuntimeRefusal || e instanceof UsbHeld)) continue;
        const error = `${failed}; ${adrift(plan.dir, previous)}`;
        log(error);
        if (e instanceof UsbHeld) throw new UsbHeld(error);
        return { ok: false, plan, status: null, rolledBack: false, error };
      }
    }
  }

  opts.step?.("health");
  log(`waiting for the health check (${device.limits.health_check_s} s after the UI started)…`);
  const after = await waitHealthy(c.g, {
    log, timeoutMs: opts.healthTimeoutMs, progress: opts.session, running: opts.running,
    notUi: switched ? oldUi : undefined, dir: plan.dir,
    reconnect: opts.reconnect && (() => c.relink("health check")),
  });

  opts.step?.("finish");
  if (isHealthy(after)) {
    // arming resets the attempt ladder: say so when it had paused boot start
    if (plan.bootStart && before?.armed && failedStarts(before) >= before.attempts_max)
      log(`boot start had paused after ${failedStarts(before)} starts that never became healthy; this install arms it again`);
    // start at power-on may have been turned off while the check ran (turning it on waits for it)
    let arm = false, settled: string;
    try {
      if (manualG2) {
        const current = await manualG2Status(await c.live(), opts.firmware);
        if (current.dir !== dir || current.session.info?.dir !== dir || !isHealthy(current))
          throw new Error("G2 session no longer confirms the committed version");
      }
      arm = plan.bootStart && !bootTurnedOff(before, await c.status(), opts);
      if (plan.bootStart && !arm) log("start at power-on was turned off during the install: leaving it off");
      settled = await (await c.live()).link.settle(dir, installId, arm, opts.detail);
    } catch (e) {
      const error = `${plan.dir} started healthy but was not settled: ${(e as Error).message}`;
      log(error);
      return { ok: false, plan, status: await c.status().catch(() => null), rolledBack: false, error };
    }
    log(settled);
    const st = await (manualG2 ? c.live().then(g => manualG2Status(g, opts.firmware)) : c.status())
      .catch((e: Error) => { log(`status after settlement: ${e.message}`); return null; });
    const unconfirmed = manualG2 && st && st.dir !== dir
      ? "current G2 version changed during settlement" : bootUnconfirmed(st, arm);
    if (unconfirmed) {
      const error = `${plan.dir} started healthy but was not settled: ${unconfirmed}`;
      log(error);
      return { ok: false, plan, status: st, rolledBack: false, error };
    }
    if (previous && !/cleanup failed/.test(settled))
      log(st?.other_versions.includes(previous) ? `kept the previous version ${previous}: a program from it still runs (a later install removes it once idle)`
        : `removed the previous version ${previous}`);
    log(arm ? "boot start armed: the next normal boot starts the platform" : "boot start off");
    log(`${plan.dir} is running and healthy`);
    return { ok: true, plan, status: await c.status().catch(() => st), rolledBack: false };
  }

  const who = suspect(after);
  const error = `the new version did not become healthy${who ? ` (suspect: ${who})` : ""}${failed && `; ${failed}`}`;
  log(error);
  let rolledBack = false, rollbackError: string | undefined, todo = "", status: TgdStatus | null = null;
  if (previous) {
    log(`rolling back to ${previous}…`);
    try {
      // a revert stops the session: over the USB link that is this link's session
      if (c.g.via === "usb" && (await c.status().catch(() => null))?.session.running) await c.stop(log);
      const rb = await (await c.reach()).link.revert(dir, installId, previous, opts.detail);
      rolledBack = !!rb.rolled?.swapped;
      if (rb.code !== Code.OK) rollbackError = `rollback: ${rb.message}`;
      else log(rb.message);
    } catch (e) {
      // a stop, reconnect or revert that failed: still the result, with the suspect (tgd may still
      // be at /vendor, so the caller's status read says what state it is in)
      rollbackError = `rollback: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (rollbackError) log(rollbackError);
    if (rolledBack) {
      try {
        log(await (await c.reach()).link.start(opts.detail));
        status = await startedStatus(c);
      } catch (e) {
        // the answer may be lost and the version run all the same: what the goggles say counts
        const why = (e as Error).message;
        status = await c.reach().then(() => startedStatus(c, 5000), () => null);
        if (status?.session.running) log(`start: ${why}; ${previous} runs all the same`);
        else log(todo = `${previous} is back but ${status ? "was not started" : "whether it runs is not known"} (${why}): type \`tg start\` (in the app: Start)`);
      }
    } else todo = c.down ? adrift(plan.dir, previous) : `type \`tg rollback\` and \`tg start\` to go back to ${previous} (in the app: Start runs ${plan.dir})`;
  } else if (c.down) todo = adrift(plan.dir, previous);
  return {
    ok: false, plan, status: status ?? await c.status().catch(() => null), rolledBack,
    error: [error, rollbackError, todo].filter(Boolean).join("; "), rollbackError, todo: todo || undefined, suspect: who,
  };
}

/** Why the status after the settle does not confirm the boot setting asked for, or null; no
 *  status is no evidence. */
export function bootUnconfirmed(st: TgdStatus | null, arm: boolean): string | null {
  if (st && st.armed === arm) return null;
  return `requested boot setting not confirmed (boot start ${!st ? "unknown: no status" : st.armed ? "armed" : "off"})`;
}

/** Remove tinkerglass (`purge`: with settings and data). `left` counts versions still in use,
 *  kept on /vendor. Over the USB link a running session is stopped first: the uninstall's result
 *  could not come back over a link that goes with it. */
export async function uninstall(g: LinkGoggles, purge: boolean, o: SessionOpts): Promise<{ left: number | null; status: TgdStatus | null }> {
  const { log } = o;
  const c = new Conn(g, o);
  log(`${purge ? "removing tinkerglass, its settings and data" : "removing tinkerglass (settings and data are kept)"}: this writes /vendor, do not switch the goggles off until it ends…`);
  if (g.via === "usb" && (await c.status().catch(() => null))?.session.running) await c.stop(log);
  let r;
  try {
    r = await (await c.live()).link.uninstall(purge, o.detail);
  } catch (e) {
    if (e instanceof LinkError && e.code === Code.NOT_INSTALLED) { log("nothing installed"); return { left: null, status: await c.status().catch(() => null) }; }
    throw e;
  }
  log(`${r.message}; the stock UI is running`);
  const left = r.uninstalled?.left ?? null;
  if (left) log(`${left} old version(s) were still in use and stay on /vendor. They no longer run and are never started again; the next install deletes them.`);
  return { left, status: await c.status().catch(() => null) };
}

/** Start at power-on: "on" at every normal power-on (also re-arms after boot start paused
 * itself), "off" only when started (tg start, the app). */
export type BootMode = "on" | "off";
export const BOOT_MODES: readonly BootMode[] = ["on", "off"];

export async function setBootMode(g: LinkGoggles, mode: BootMode, detail?: OnProgress): Promise<string> {
  return (await g.link.setBoot(mode === "on" ? LinkBootMode.ON : LinkBootMode.OFF, detail)).message;
}

// An ordinary start can race another client while the supervisor is still
// waiting for the UI. Observe its launch without sending a second request.
async function observeLaunch(g: LinkGoggles, o: SessionOpts, fw: FirmwareInfo, dir?: string) {
  o.log("waiting for the pending G2 launch…");
  const c = new Conn(g, o);
  const after = await waitHealthy(g, {
    log: o.log, timeoutMs: o.healthTimeoutMs, progress: o.session, running: o.running, dir,
    reconnect: o.reconnect && (() => c.relink("health check")),
  });
  return { ok: launchHealthy(after, fw, dir), status: after };
}

/** (Re)start the session as at boot (tgd in the stock UI's domain); wait for health. A running
 *  session is stopped first: over the USB link that ends the link (`reconnect`). */
export async function startSession(g: LinkGoggles, o: SessionOpts, selected?: TgdStatus): Promise<SessionResult> {
  const { log } = o;
  const c = new Conn(g, o);
  log("starting the mods…");
  const fw = manualFirmware(g, o);
  const before = fw ? await launchTarget(await c.live(), fw) : await c.status().catch(() => null);
  const dir = fw ? before?.dir : undefined;
  if (fw && selected && selected.dir !== dir)
    throw new Error("G2 selection changed before launch");
  if (fw && selected && !selected.session.running && before?.session.running)
    return observeLaunch(c.g, o, fw, dir);
  if (fw && c.down) throw new Error("G2 disconnected after the launch check");
  if (before?.session.running) await c.stop(log);
  const ready = await c.live();
  if (fw && (before?.session.running || ready !== g)) {
    const current = await launchTarget(ready, fw);
    if (current.dir !== dir || current.session.running)
      throw new Error("G2 selection or session changed during restart");
  }
  log(await ready.link.start(o.detail));
  const s = await waitHealthy(c.g, {
    log, timeoutMs: o.healthTimeoutMs, progress: o.session, running: o.running, dir,
    notUi: fw && before?.session.running ? sessionView(before).ui : null,
    reconnect: o.reconnect && (() => c.relink("health check")),
  });
  return { ok: launchHealthy(s, fw, dir), status: s };
}

/** Apply changed settings: a running session reloads its UI (what the goggles' settings app
 * does: no stock UI in between, so no settle wait for it), switches in place when `current`
 * changed (e.g. after `tg rollback`), or starts a session otherwise. Waits for health like a start. */
export async function reloadSession(g: LinkGoggles, o: SessionOpts, starting = startSession): Promise<SessionResult> {
  const fw = manualFirmware(g, o);
  const s = fw ? await launchTarget(g, fw) : await g.status();
  const ui = sessionView(s).ui;
  if (fw && s?.session.running && (!ui || !isHealthy(s))) return observeLaunch(g, o, fw, s.dir);
  const selected = fw && s ? s : undefined;
  if (!s?.session.running || !ui) return starting(g, o, selected);
  const { log } = o;
  const c = new Conn(g, o);
  const cur = s.dir?.split("/").pop();
  if (cur && s.session.info?.dir && s.session.info.dir !== cur) {
    if (!canSwitch(s)) return starting(c.g, o, selected);
    log(`switching the running session to ${cur}…`);
    let switched = false;
    try {
      await c.g.link.switchVersion();
      switched = await runsDir(c, cur, isHealthy(s), o);
      if (!switched) log("the running session kept its version; restarting it");
    } catch (e) {
      if (c.g.link.lost) switched = await runsDir(c, cur, isHealthy(s), o);
      if (!switched) log(`the running session did not switch (${(e as Error).message}); restarting it`);
    }
    if (!switched) return starting(c.g, o, selected);
    const after = await waitHealthy(c.g, {
      log, timeoutMs: o.healthTimeoutMs, progress: o.session, running: o.running, notUi: ui, dir: cur,
      reconnect: o.reconnect && (() => c.relink("health check")),
    });
    return { ok: launchHealthy(after, fw, cur) && after?.session.info?.dir === cur && sessionView(after).ui !== ui, status: after };
  }
  log("reloading the mods…");
  await g.link.reload();
  const after = await waitHealthy(g, {
    log, timeoutMs: o.healthTimeoutMs, progress: o.session, running: o.running, notUi: ui,
    dir: fw ? cur : undefined,
    reconnect: o.reconnect && (() => c.relink("health check")),
  });
  return { ok: launchHealthy(after, fw, cur) && sessionView(after).ui !== ui, status: after };
}
