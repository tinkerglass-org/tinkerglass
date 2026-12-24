// How tinkerglass is installed, started and removed on the connected goggles. The two layouts differ
// in that, so each has a backend, picked here once from the firmware contract:
//   versioned (Goggles 3)  install.ts: requests of the control protocol; tgd swaps
//                          /vendor/tinkerglass/v<version>-<id>
//   flat (Goggles N3)      flatbackend.ts: the host writes flat files into /vendor, SELinux stays
//                          enforcing
// Everything else (status, settings, files, logs, stop, reboot) is the same on both and goes to the
// goggles through LinkGoggles. Hosts (`tg`, the web app) ask a backend, and whether it has a part;
// only backends look at the layout (host/core/test/backend.test.ts checks that).
import type { Bundle } from "./bundle.ts";
import { device, platformName, type FirmwareInfo } from "./contract.ts";
import { flatBackend } from "./flatbackend.ts";
import type { LinkGoggles } from "./goggles.ts";
import { install, reloadSession, setBootMode, startSession, uninstall, type BootMode, type InstallOpts, type InstallResult, type SessionOpts, type SessionResult } from "./install.ts";
import type { Plan, Selection } from "./plan.ts";
import type { TgdStatus } from "./tgd.ts";
import type { ServiceRunner } from "./vendorpush.ts";

/** The goggles' dji_services command channel, open for one operation. */
export interface ServiceChannel {
  run: ServiceRunner;
  close: () => Promise<void>;
}

export interface HostOpts {
  /** opens the service channel; called only by a backend that works through it */
  service?: () => Promise<ServiceChannel>;
}

/** What only some goggles have. */
export interface BackendParts {
  /** an install into RAM (`target: "ram"`), a try that a restart undoes */
  readonly ram: boolean;
  /** the tinkerglass USB mode (link interfaces, streams) */
  readonly usbMode: boolean;
  /** the version before, to swap back to */
  readonly rollback: boolean;
  /** a persistent install (`target: "vendor"`), with its start at power-on and its uninstall */
  readonly persistent: boolean;
}

export interface Backend extends BackendParts {
  /** everything of ours on the goggles, as shell words (may hold a glob) */
  readonly ownPaths: readonly string[];
  installBytes(plan: Plan, fw: FirmwareInfo): Promise<{ vendor: number; data: number }>;
  install(g: LinkGoggles, bundle: Bundle, sel: Selection, opts: InstallOpts & HostOpts): Promise<InstallResult>;
  uninstall(g: LinkGoggles, purge: boolean, o: SessionOpts & HostOpts): Promise<{ left: number | null; status: TgdStatus | null }>;
  start(g: LinkGoggles, o: SessionOpts & HostOpts): Promise<SessionResult>;
  /** apply changed settings: the running UI again, without more of a restart than needed */
  reload(g: LinkGoggles, o: SessionOpts & HostOpts): Promise<SessionResult>;
  /** what happened, as a line for people */
  setBootMode(g: LinkGoggles, mode: BootMode, o: Pick<SessionOpts, "detail"> & HostOpts): Promise<string>;
}

const versionedBackend: Backend = {
  ownPaths: [device.paths.vendor_root, device.paths.data_root],
  async installBytes(plan) {
    const index = new TextEncoder().encode(plan.index).length;
    return { vendor: plan.files.reduce((sum, f) => sum + f.data.length, index), data: 0 };
  },
  ram: true, usbMode: true, rollback: true, persistent: true,
  install, uninstall,
  start: startSession,
  reload: (g, o) => reloadSession(g, o),
  setBootMode: (g, mode, o) => setBootMode(g, mode, o.detail),
};

/** The backend for this firmware; the versioned one while the firmware is not known. A versioned
 *  platform's own values (contract usb_mode, headless, persistent_install, boot_stanza) adjust its
 *  parts, its reload and its arming. */
export function backendOf(fw: FirmwareInfo | null | undefined): Backend {
  if (fw?.installLayout === "vendor_flat") return flatBackend(fw);
  if (!fw || (fw.usbMode && !fw.headless && fw.persistentInstall && !fw.bootStanza)) return versionedBackend;
  const headless = fw.headless;
  const b: Backend = {
    ...versionedBackend, usbMode: fw.usbMode, reload: (g, o) => reloadSession(g, o, startSession, headless),
    setBootMode: (g, mode, o) => setBootMode(g, mode, o.detail, fw),
  };
  return fw.persistentInstall ? b : ramOnly(b, fw.platform);
}

/** RAM sessions only (contract persistent_install false). The persistent operations refuse before
 *  they reach the goggles, whichever host calls them. */
function ramOnly(b: Backend, platform: string): Backend {
  const refuse = (what: string) => Promise.reject(unavailable(platform, what));
  return {
    ...b, rollback: false, persistent: false,
    install: (g, bundle, sel, opts) => opts.target === "ram" ? b.install(g, bundle, sel, opts) : refuse("a persistent install"),
    uninstall: () => refuse("an uninstall"),
    setBootMode: () => refuse("start at power-on"),
  };
}

const unavailable = (platform: string, what: string) => new Error(`${what} is not available on the ${platformName(platform)}`);

/** Throws, naming the goggles, when they do not have what a command is about. */
export function requirePart(fw: FirmwareInfo | null | undefined, part: keyof BackendParts, what: string): void {
  if (!backendOf(fw)[part]) throw unavailable(fw?.platform ?? "", what);
}
