// App state: one connection, one flow. Screens read from `app`, actions are
// methods. Everything device-related goes through the host core.
import { asset } from "$app/paths";
import { bootStartState, type BootStartState } from "#core/bootstart.ts";
import { readBundle, sha256Hex, type Bundle } from "#core/bundle.ts";
import { firmwareFromBuild, firmwareInfo, type FirmwareInfo } from "#core/contract.ts";
import { sleep } from "#core/device.ts";
import { tgd, isHealthy, log as tgdLog, status, suspect, type TgdStatus } from "#core/tgd.ts";
import { install, readStatus, reloadSession, setBootStart, setSafeMode, startSession, uninstall, writeConfig, writeData, type SessionOpts, type SessionResult } from "#core/install.ts";
import { isCore } from "#core/manifest.ts";
import { detectLegacy, type LegacyInstall } from "#core/legacy.ts";
import { defaultSelection } from "#core/plan.ts";
import { selinuxMode, type SelinuxMode } from "#core/selinux.ts";
import { isRunning } from "#core/session.ts";
import { enableAdb } from "#core/usb.ts";
import { connection } from "./connection.svelte.ts";
import { timeline, type Timeline } from "./progress.ts";
import { BUNDLE_PATH, BUNDLE_SHA256, PREVIEW_PR, SOURCE } from "./site.ts";
import { BUSY_LOCK } from "./update.svelte.ts";
import { WebAdbDevice, grantedAdbDevice } from "./webadb.ts";

export type Screen = "start" | "connecting" | "install" | "working" | "overview";
/** where a connect is: enabling ADB over DUML, waiting for the goggles to come back, reading */
export type ConnectStage = "usb" | "waiting" | "reading";
export type OpKind = "install" | "try" | "update" | "restart" | "save";

function stored(key: string, dflt: boolean): boolean {
  try { return localStorage.getItem(key) === null ? dflt : localStorage.getItem(key) === "1"; } catch { return dflt; }
}
function store(key: string, v: boolean | string) {
  try { localStorage.setItem(key, typeof v === "string" ? v : v ? "1" : "0"); } catch { /* private mode */ }
}
function storedNumber(key: string): number | null {
  try { const n = Number(localStorage.getItem(key)); return Number.isFinite(n) && n > 0 ? n : null; } catch { return null; }
}

class App {
  screen = $state<Screen>("start");
  stage = $state<ConnectStage>("usb");
  dev = $state<WebAdbDevice | null>(null);
  fw = $state<FirmwareInfo | null>(null);
  status = $state<TgdStatus | null>(null);
  legacy = $state<LegacyInstall | null>(null);
  bundle = $state<Bundle | null>(null);
  lines = $state<string[]>([]);
  error = $state<string | null>(null);
  busy = $state<string | null>(null);
  /** progress of the operation that is running (install, try, update, restart, save) */
  progress = $state<Timeline | null>(null);
  /** what that operation is, for the progress view */
  op = $state<{ kind: OpKind; title: string } | null>(null);
  /** the mods run (the loader's early report), tgd's full check is still to come */
  finalCheck = $state(false);
  devMode = $state(stored("tg.dev", false));
  /** developer option: leave SELinux permissive after installs and starts (denials only logged) */
  permissive = $state(stored("tg.permissive", false));
  selinux = $state<SelinuxMode | null>(null);
  needClick = $state(false);
  /** pending firmware question: the flow waits for the user's answer */
  fwQuestion = $state<{ fw: FirmwareInfo; when: "connect" | "install"; answer: (ok: boolean) => void } | null>(null);
  /** the user said yes to this untested firmware (asked once per connection) */
  fwAccepted = $state(false);

  log = (s: string) => { this.lines = [...this.lines.slice(-400), s]; };

  get healthy() { return isHealthy(this.status); }
  /** running for display: healthy, or the early report says so */
  get running() { return isRunning(this.status); }
  get suspect() { return suspect(this.status); }
  get updateAvailable() {
    return !!this.status?.installed && !!this.bundle && this.bundle.meta.version !== this.status.version;
  }
  get bootState(): BootStartState { return bootStartState(this.status, !!this.fw?.bootStart); }
  /** "Try" first: on PR previews (nothing there is reviewed) */
  get tryDefault() { return SOURCE === "preview"; }

  setDevMode(on: boolean) { this.devMode = on; store("tg.dev", on); }
  setPermissive(on: boolean) { this.permissive = on; store("tg.permissive", on); }

  /** Sessions run as at boot, exactly as from ./tg (same core code). */
  private session(): SessionOpts {
    return {
      firmware: this.fw ?? firmwareInfo(null), log: this.log, permissive: this.devMode && this.permissive,
      session: (p) => { if (this.progress) { this.progress.session = p; this.progress.sessionAt = Date.now(); } },
      running: (s) => { this.status = s; },
    };
  }

  private sessionFailed(r: SessionResult): never {
    throw new Error(r.status?.session.running
      ? "The mods did not pass their health check (see Logs)."
      : `The mods stopped${r.status?.last_crash ? `: ${r.status.last_crash}` : " (see Logs)."}`);
  }

  /** A session operation (restart, applying settings) with the progress view's timeline. */
  private async watched(kind: "restart" | "save", title: string, fn: () => Promise<SessionResult>) {
    this.op = { kind, title };
    // a restart of a running session reloads its UI (no stock UI, nothing to settle); a stopped
    // one starts, and tgd logs a settle wait if the stock UI is young (the view picks it up)
    this.progress = timeline(["start", "health"], Date.now(), { step: "start" });
    try {
      const r = await fn();
      this.status = r.status;
      if (!r.ok) this.sessionFailed(r);
    } finally {
      this.progress = null;
      this.op = null;
      await this.refresh().catch(() => {});
    }
  }

  async loadBundle(): Promise<Bundle> {
    if (this.bundle) return this.bundle;
    // the bundle is copied into static/ at build time (./tg web, CI), so it is not a typed asset
    const r = await fetch((asset as (p: string) => string)(`/${BUNDLE_PATH}`));
    if (!r.ok) throw new Error("this site has no mod bundle (run ./tg web, or the release build)");
    const zip = new Uint8Array(await r.arrayBuffer());
    // app and bundle are one pair: never install a bundle of another deploy with this code
    if (BUNDLE_SHA256 && (await sha256Hex(zip)) !== BUNDLE_SHA256)
      throw new Error("this page and the mod bundle on the server are from different versions of the site (it was just updated): reload the page");
    this.bundle = await readBundle(zip, SOURCE);
    return this.bundle;
  }

  /** Run one operation: `busy` names it (an update waits for it, see UpdateNotice), errors
   *  end up in `error`. Nested calls keep the outer label. */
  private async guard(label: string, fn: () => Promise<void>) {
    const outer = this.busy;
    if (!outer) this.error = null;
    this.busy = label;
    try { await (outer ? fn() : holdBusyLock(fn)); } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
      this.log(`error: ${this.error}`);
    } finally { this.busy = outer; }
  }

  private setFw(fw: FirmwareInfo | null) {
    this.fw = fw;
    connection.fw = fw;
  }

  /** Connect: use a granted ADB device, else enable ADB over DUML first. */
  connect = () => this.guard("Connecting", async () => {
    this.screen = "connecting";
    this.stage = "usb";
    this.needClick = false;
    try {
      let dev: WebAdbDevice | null = null;
      if (await grantedAdbDevice()) dev = await WebAdbDevice.connect(false);
      else {
        const r = await enableAdb(navigator.usb, {
          log: this.log,
          allowScan: this.devMode && stored("tg.scan", false),
          confirmFirmware: (fw) => fw.status === "supported" ? Promise.resolve(true) : this.askFirmware(fw, "connect"),
        });
        this.setFw(r.alreadyEnabled ? null : r.firmware);
        this.stage = "waiting";
        this.log("waiting for the goggles to come back in ADB mode…");
        // they re-enumerate within a few seconds; look twice a second
        for (let i = 0; i < 30 && !dev; i++) {
          await sleep(500);
          try { if (await grantedAdbDevice()) dev = await WebAdbDevice.connect(false); } catch { /* settling */ }
        }
        if (!dev) { this.needClick = true; this.screen = "start"; this.log("click Connect again to choose the goggles in ADB mode"); return; }
      }
      this.dev = dev;
      await this.afterConnect();
    } catch (e) {
      this.screen = "start";
      throw e;
    }
  });

  /** Second click after enabling (some systems need a fresh permission). */
  pickDevice = () => this.guard("Connecting", async () => {
    this.dev = await WebAdbDevice.connect(true);
    this.needClick = false;
    this.screen = "connecting";
    try { await this.afterConnect(); } catch (e) { this.screen = "start"; throw e; }
  });

  private askFirmware(fw: FirmwareInfo, when: "connect" | "install"): Promise<boolean> {
    return new Promise((resolve) => {
      this.fwQuestion = { fw, when, answer: (ok) => { this.fwQuestion = null; if (ok) this.fwAccepted = true; resolve(ok); } };
    });
  }

  answerFirmware(ok: boolean) {
    this.fwQuestion?.answer(ok);
  }

  private async afterConnect() {
    const dev = this.dev!;
    this.stage = "reading";
    this.log(`connected (${dev.label})`);
    connection.connected = true;
    if (!this.fw?.version) {
      const build = (await dev.sh("getprop ro.dji.build.version")).out.trim();
      this.setFw(firmwareInfo(firmwareFromBuild(build)));
    }
    // SELinux stays as it is (enforcing after a boot): our state is readable from the ADB
    // shell either way; installs switch to permissive for the commit and back afterwards
    this.status = await readStatus(dev, this.fw!, this.log);
    // independent reads, at once (one ADB connection carries several shells)
    const [legacy, mode] = await Promise.all([detectLegacy(dev), selinuxMode(dev).catch(() => null), this.loadBundle()]);
    this.legacy = legacy;
    this.selinux = mode;
    this.screen = this.status?.installed ? "overview" : "install";
  }

  refresh = async () => {
    if (!this.dev) return;
    try { this.status = await status(this.dev); } catch (e) {
      try { await this.dev.reconnect(); this.status = await status(this.dev); } catch { throw e; }
    }
    this.selinux = await selinuxMode(this.dev).catch(() => null);
  };

  /** Bytes an install of `mods` uploads (for the time estimate before the upload starts). */
  private uploadBytes(bundle: Bundle, mods: string[]): number {
    const want = new Set(mods);
    return bundle.meta.runtime.files.reduce((s, f) => s + f.size, 0) + bundle.meta.mods
      .filter((m) => isCore(m.manifest.id) || want.has(m.manifest.id))
      .reduce((s, m) => s + m.files.reduce((t, f) => t + f.size, 0), 0);
  }

  /** Install (or update) the mods and start them. Boot start stays as it is: an armed one
   *  stays armed; it is never switched on here (that is its own switch on the overview).
   *  `ram`: a try, gone after the goggles restart. */
  install = (mods: string[], opts: { ram: boolean }) => {
    const update = !!this.status?.installed && !opts.ram;
    return this.guard(opts.ram ? "Trying" : update ? "Updating" : "Installing", async () => {
      const fw = this.fw ?? firmwareInfo(null);
      if (fw.status !== "supported" && !this.fwAccepted && !(await this.askFirmware(fw, "install"))) return;
      const bundle = await this.loadBundle();
      this.op = {
        kind: opts.ram ? "try" : update ? "update" : "install",
        title: opts.ram ? "Trying the mods" : update ? `Updating to ${bundle.meta.version}` : "Installing tinkerglass",
      };
      this.progress = timeline(["check", "prepare", "upload", "commit", "start", "health"], Date.now(), {
        totalHint: this.uploadBytes(bundle, mods), priorRate: storedNumber("tg.rate"),
      });
      this.finalCheck = false;
      this.screen = "working";
      const s = this.session();
      try {
        const res = await install(this.dev!, bundle, { mods, bootStart: !!this.status?.armed && !opts.ram }, {
          firmware: fw, target: opts.ram ? "ram" : "vendor", log: this.log, replaceNatartos: true,
          // the session was stopped (no in-place switch): its stock UI settles from here
          stopped: () => { if (this.progress) this.progress.stoppedAt = Date.now(); },
          step: (st) => {
            const p = this.progress!;
            p.step = st;
            p.stepAt = Date.now();
          },
          progress: (d, t) => {
            const p = this.progress!;
            if (p.upload.firstAt === null) { p.upload.firstAt = Date.now(); p.upload.firstDone = d; }
            p.upload.done = d;
            p.upload.total = t;
          },
          client: `web ${bundle.meta.version}${SOURCE === "preview" ? ` preview${PREVIEW_PR ? ` #${PREVIEW_PR}` : ""}` : ""}`,
          permissive: s.permissive,
          session: s.session,
          // the mods run: show the overview while tgd's check finishes in the background
          running: (st) => { this.status = st; this.finalCheck = true; this.screen = "overview"; },
        });
        this.status = res.status;
        const u = this.progress!.upload;
        if (u.firstAt !== null && u.done > u.firstDone) {
          const rate = (u.done - u.firstDone) / Math.max(0.001, (Date.now() - u.firstAt) / 1000);
          if (rate > 0) store("tg.rate", String(Math.round(rate)));
        }
        if (!res.ok)
          this.error = this.finalCheck
            ? `The mods started, but stopped before their final check${res.suspect ? ` (most likely ${res.suspect})` : ""}.${res.rolledBack ? " The previous version is back." : ""}`
            : `${res.error}${res.rolledBack ? ". The previous version is back." : ""}`;
      } finally {
        this.progress = null;
        this.op = null;
        this.finalCheck = false;
        if (this.legacy?.present) this.legacy = await detectLegacy(this.dev!).catch(() => this.legacy);
        this.selinux = await selinuxMode(this.dev!).catch(() => null);
        if (!this.status) await this.refresh().catch(() => {});
        this.screen = this.status?.installed ? "overview" : "install";
      }
    });
  };

  restart = () => this.guard("Restarting", () => this.watched("restart", "Restarting the mods", () => reloadSession(this.dev!, this.session())));

  stop = () => this.guard("Stopping", async () => {
    const r = await tgd(this.dev!, "stop");
    if (!r.ok) throw new Error(r.error);
    await this.refresh();
  });

  setConfig = (mod: string, text: string, restart: boolean) => this.guard("Saving", async () => {
    await writeConfig(this.dev!, mod, text, null);
    if (restart) await this.watched("save", "Applying the settings", () => reloadSession(this.dev!, this.session()));
  });

  setData = (mod: string, file: string, data: Uint8Array, restart: boolean) => this.guard("Uploading", async () => {
    await writeData(this.dev!, mod, file, data);
    if (restart) await this.watched("save", "Applying the picture", () => reloadSession(this.dev!, this.session()));
  });

  /** Start at power-on: plants or removes the boot trigger. Nothing restarts. */
  bootStart = (on: boolean) => this.guard(on ? "Turning on start at power-on" : "Turning off start at power-on", async () => {
    const dev = this.dev!;
    // an install from before boot.rc was always installed: reinstall once, then arm
    if (on && !this.status?.boot_start_installed) await this.install(this.selection(), { ram: false });
    await setBootStart(dev, on, this.session());
    this.status = await status(dev);
  });

  safeMode = (on: boolean) => this.guard(on ? "Pausing mods" : "Resuming mods", async () => {
    await setSafeMode(this.dev!, on, this.session());
    if (!on) await this.watched("restart", "Starting the mods", () => startSession(this.dev!, this.session()));
    else await this.refresh();
  });

  remove = (purge: boolean) => this.guard("Uninstalling", async () => {
    await uninstall(this.dev!, purge, this.fw ?? firmwareInfo(null), this.log, this.session().permissive);
    await this.refresh();
    this.screen = "install";
  });

  deviceLog = async (lines = 400) => (this.dev ? tgdLog(this.dev, lines) : "");

  /** Mods to preselect: what is installed, else the bundle's defaults. */
  selection(): string[] {
    const inst = (this.status?.mods ?? []).filter((m) => m.kind !== "core").map((m) => m.id);
    return inst.length ? inst : this.bundle ? defaultSelection(this.bundle) : [];
  }

  disconnect = async () => {
    await this.dev?.close();
    this.dev = null;
    this.status = null;
    this.fwAccepted = false;
    connection.connected = false;
    this.setFw(null);
    this.screen = "start";
  };
}

/** Other tabs of this site see the operation through the lock (Web Locks, per origin). */
const holdBusyLock = (fn: () => Promise<void>) =>
  typeof navigator !== "undefined" && navigator.locks ? navigator.locks.request(BUSY_LOCK, { mode: "shared" }, fn) : fn();

export const app = new App();
