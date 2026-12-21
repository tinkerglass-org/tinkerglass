// Pure-Node controller behind the Electron IPC bridge (zero Electron imports so unit tests
// run cleanly without downloading Electron). Reuses the CLI's WinUSB (`koffi`), DJI `libusb0`
// (`koffi`), and HostRuntime directly.
import { randomUUID } from "node:crypto";
import { device } from "../../core/src/contract.ts";
import type { Pipe } from "../../core/src/link.ts";
import { hostPlatformKey } from "../../core/src/mod/host-artifact.ts";
import type { HostDecl } from "../../core/src/mod/manifest.ts";
import { githubModSource } from "../../core/src/mod/source.ts";
import { getLibUsb0Devices } from "../../cli/src/libusb0-pipe.ts";
import { defaultHostRuntime, HostRuntime, hostCacheDir } from "../../cli/src/host-runtime.ts";
import { openWindowsLinkPipe } from "../../cli/src/winusb-pipe.ts";
import { applySiteUpdate, checkSiteUpdate, resolveActiveSite, type ActiveSiteInfo } from "./site-cache.ts";

export interface DumlDeviceSummary {
  id: string;
  vid: number;
  pid: number;
  serialNumber: string;
  productName: string;
  driver: "libusb0" | "libusb";
  configurations: USBConfiguration[];
}

export interface DesktopUsbDeps {
  openLinkPipe: () => Promise<Pipe | null>;
  listDumlDevices: () => Promise<USBDevice[]>;
}

const defaultUsbDeps: DesktopUsbDeps = {
  async openLinkPipe() {
    if (process.platform === "win32") return await openWindowsLinkPipe();
    return null;
  },
  async listDumlDevices() {
    if (process.platform === "win32") return await getLibUsb0Devices(device.usb.vid);
    return [];
  },
};

export interface DesktopHostReq {
  modId: string;
  version: string;
  sourceUrl: string;
  tag: string;
  host: HostDecl;
  serial?: string;
  allowUntrusted?: boolean;
}

export interface ShellUpdateStatus {
  state: "idle" | "checking" | "available" | "downloaded" | "error";
  version?: string;
  error?: string;
}

export interface DesktopShellUpdater {
  status(): ShellUpdateStatus;
  check(): Promise<ShellUpdateStatus>;
  install(): Promise<void>;
}

export interface DesktopBridgeOptions {
  appVersion: string;
  bundledSiteDir: string;
  siteCacheDir: string;
  usb?: DesktopUsbDeps;
  hostRuntime?: HostRuntime;
  cacheDir?: string;
  openExternal?: (url: string) => Promise<void>;
  onSiteChanged?: () => void;
  shellUpdater?: DesktopShellUpdater;
  fetcher?: typeof fetch;
}

/** Manages open USB link pipes and DUML device handles owned by the desktop main process. */
export class DesktopUsbManager {
  private readonly deps: DesktopUsbDeps;
  private readonly links = new Map<string, Pipe>();
  private readonly duml = new Map<string, USBDevice>();

  constructor(deps: DesktopUsbDeps = defaultUsbDeps) {
    this.deps = deps;
  }

  async linkOpen(): Promise<{ id: string } | null> {
    const pipe = await this.deps.openLinkPipe();
    if (!pipe) return null;
    const id = randomUUID();
    this.links.set(id, pipe);
    return { id };
  }

  async linkSend(id: string, data: Uint8Array): Promise<void> {
    const pipe = this.links.get(id);
    if (!pipe) throw new Error("USB link handle is closed");
    await pipe.send(data);
  }

  async linkRecv(id: string): Promise<Uint8Array> {
    const pipe = this.links.get(id);
    if (!pipe) throw new Error("USB link handle is closed");
    return await pipe.recv();
  }

  async linkClose(id: string): Promise<void> {
    const pipe = this.links.get(id);
    if (!pipe) return;
    this.links.delete(id);
    await pipe.close().catch(() => {});
  }

  async dumlList(): Promise<DumlDeviceSummary[]> {
    // Only replace closed entries; keep handles that are actively open.
    for (const [id, dev] of this.duml) {
      if (!dev.opened) this.duml.delete(id);
    }
    const found = await this.deps.listDumlDevices();
    const out: DumlDeviceSummary[] = [];
    for (const dev of found) {
      const id = dev.serialNumber ? `libusb0:${dev.serialNumber}` : randomUUID();
      if (!this.duml.has(id)) this.duml.set(id, dev);
      out.push({
        id,
        vid: dev.vendorId,
        pid: dev.productId,
        serialNumber: dev.serialNumber ?? "",
        productName: dev.productName ?? "DJI Goggles",
        driver: process.platform === "win32" ? "libusb0" : "libusb",
        configurations: dev.configurations as USBConfiguration[],
      });
    }
    return out;
  }

  private getDuml(id: string): USBDevice {
    const dev = this.duml.get(id);
    if (!dev) throw new Error(`unknown DUML device: ${id}`);
    return dev;
  }

  async dumlOpen(id: string): Promise<void> { await this.getDuml(id).open(); }
  async dumlSelectConfig(id: string, cfg: number): Promise<void> { await this.getDuml(id).selectConfiguration(cfg); }
  async dumlClaim(id: string, iface: number): Promise<void> { await this.getDuml(id).claimInterface(iface); }
  async dumlRelease(id: string, iface: number): Promise<void> { await this.getDuml(id).releaseInterface(iface); }
  async dumlTransferOut(id: string, ep: number, data: Uint8Array): Promise<number> {
    const r = await this.getDuml(id).transferOut(ep, data as BufferSource);
    return r.bytesWritten;
  }
  async dumlTransferIn(id: string, ep: number, len: number): Promise<Uint8Array> {
    const r = await this.getDuml(id).transferIn(ep, len);
    if (!r.data) return new Uint8Array();
    return new Uint8Array(r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength));
  }
  async dumlClearHalt(id: string, dir: USBDirection, ep: number): Promise<void> {
    await this.getDuml(id).clearHalt(dir, ep);
  }
  async dumlClose(id: string): Promise<void> {
    const dev = this.duml.get(id);
    if (!dev) return;
    await dev.close().catch(() => {});
  }

  async closeAll(): Promise<void> {
    const linkClosers = [...this.links.keys()].map((id) => this.linkClose(id));
    const dumlClosers = [...this.duml.values()].map((dev) => dev.close().catch(() => {}));
    this.duml.clear();
    await Promise.all([...linkClosers, ...dumlClosers]);
  }
}

/** Complete IPC handler map used by Electron main.ts (and directly in unit tests). */
export class DesktopBridgeController {
  readonly usb: DesktopUsbManager;
  readonly hostRuntime: HostRuntime;
  private readonly opts: DesktopBridgeOptions;
  private readonly cacheDir: string;

  constructor(opts: DesktopBridgeOptions) {
    this.opts = opts;
    this.usb = new DesktopUsbManager(opts.usb);
    this.hostRuntime = opts.hostRuntime ?? defaultHostRuntime;
    this.cacheDir = opts.cacheDir ?? hostCacheDir();
  }

  activeSite(): ActiveSiteInfo {
    return resolveActiveSite(this.opts.bundledSiteDir, this.opts.siteCacheDir);
  }

  handlers(): Record<string, (...args: unknown[]) => unknown> {
    return {
      "app:info": () => ({
        version: this.opts.appVersion,
        platform: process.platform,
        arch: process.arch,
      }),
      "app:openExternal": async (url: unknown) => {
        if (typeof url !== "string" || !/^https?:\/\//.test(url))
          throw new Error("only http(s) URLs may be opened externally");
        await this.opts.openExternal?.(url);
      },
      "site:info": () => this.activeSite(),
      "site:checkUpdate": () => {
        const info = this.activeSite();
        return checkSiteUpdate({
          currentVersion: info.activeVersion ?? this.opts.appVersion,
          cacheDir: this.opts.siteCacheDir,
          fetcher: this.opts.fetcher,
        });
      },
      "site:applyUpdate": () => {
        const applied = applySiteUpdate(this.opts.siteCacheDir);
        if (applied) this.opts.onSiteChanged?.();
        return applied;
      },
      "updater:status": () => this.opts.shellUpdater?.status() ?? { state: "idle" as const },
      "updater:check": async () => this.opts.shellUpdater ? await this.opts.shellUpdater.check() : { state: "idle" as const },
      "updater:install": async () => { await this.opts.shellUpdater?.install(); },
      "usb:linkOpen": () => this.usb.linkOpen(),
      "usb:linkSend": (id: unknown, data: unknown) => this.usb.linkSend(String(id), data as Uint8Array),
      "usb:linkRecv": (id: unknown) => this.usb.linkRecv(String(id)),
      "usb:linkClose": (id: unknown) => this.usb.linkClose(String(id)),
      "usb:dumlList": () => this.usb.dumlList(),
      "usb:dumlOpen": (id: unknown) => this.usb.dumlOpen(String(id)),
      "usb:dumlSelectConfig": (id: unknown, cfg: unknown) => this.usb.dumlSelectConfig(String(id), Number(cfg)),
      "usb:dumlClaim": (id: unknown, iface: unknown) => this.usb.dumlClaim(String(id), Number(iface)),
      "usb:dumlRelease": (id: unknown, iface: unknown) => this.usb.dumlRelease(String(id), Number(iface)),
      "usb:dumlTransferOut": (id: unknown, ep: unknown, data: unknown) => this.usb.dumlTransferOut(String(id), Number(ep), data as Uint8Array),
      "usb:dumlTransferIn": (id: unknown, ep: unknown, len: unknown) => this.usb.dumlTransferIn(String(id), Number(ep), Number(len)),
      "usb:dumlClearHalt": (id: unknown, dir: unknown, ep: unknown) => this.usb.dumlClearHalt(String(id), dir as USBDirection, Number(ep)),
      "usb:dumlClose": (id: unknown) => this.usb.dumlClose(String(id)),
      "host:status": (req: unknown) => {
        const r = req as { modId: string; version: string; host?: HostDecl };
        const st = this.hostRuntime.companionStatus(r.modId, r.version);
        const key = hostPlatformKey(process.platform, process.arch);
        const hasBin = !!(r.host?.bin && key && r.host.bin.assets[key]);
        return {
          available: true,
          hasBin,
          hasModule: !!r.host?.module,
          state: st.state,
          ...(st.version ? { version: st.version } : {}),
          ...(st.progress ? { progress: st.progress } : {}),
          ...(st.url ? { url: st.url } : {}),
          ...(st.embedUrl ? { embedUrl: st.embedUrl } : {}),
        };
      },
      "host:startCompanion": async (req: unknown) => {
        const r = req as DesktopHostReq;
        if (!r.host?.bin) throw new Error(`${r.modId} declares no host binary`);
        const started = await this.hostRuntime.startCompanion({
          modId: r.modId,
          version: r.version,
          source: githubModSource(r.sourceUrl),
          tag: r.tag,
          bin: r.host.bin,
          serial: r.serial,
          allowUntrusted: r.allowUntrusted,
          fetcher: this.opts.fetcher,
        });
        return { url: started.url, embedUrl: started.embedUrl };
      },
      "host:stopCompanion": (modId: unknown) => this.hostRuntime.stopCompanion(String(modId)),
      "host:callModule": (req: unknown) => {
        const r = req as DesktopHostReq & { method: string; params: unknown };
        if (!r.host?.module) throw new Error(`${r.modId} declares no host module`);
        return this.hostRuntime.callModuleRpc(
          {
            modId: r.modId,
            version: r.version,
            source: githubModSource(r.sourceUrl),
            tag: r.tag,
            module: r.host.module,
            allowUntrusted: r.allowUntrusted,
            fetcher: this.opts.fetcher,
          },
          r.method,
          r.params,
          { modId: r.modId, version: r.version, cacheDir: this.cacheDir, serial: r.serial, log: (l) => console.info(`[${r.modId}] ${l}`) },
        );
      },
    };
  }

  async closeAll(): Promise<void> {
    await Promise.all([this.usb.closeAll(), this.hostRuntime.stopAll()]);
  }
}
