// Typed wrapper for the Electron desktop preload bridge (`window.tgDesktop`).
// Returns null in normal browsers so tinkerglass.org keeps using pure WebUSB.
import type { Pipe } from "#core/link.ts";
import type { HostDecl } from "#core/mod/manifest.ts";
import type { PanelHostStatus } from "../../../../device/sdk/panel.ts";

export interface SiteCacheInfo {
  activeDir: string;
  activeVersion: string | null;
  pendingVersion: string | null;
  usingCache: boolean;
}

export interface SiteUpdateResult {
  available: boolean;
  version?: string;
  error?: string;
}

export interface ShellUpdateStatus {
  state: "idle" | "checking" | "available" | "downloaded" | "error";
  version?: string;
  error?: string;
}

export interface DesktopDumlDeviceInfo {
  id: string;
  vid: number;
  pid: number;
  serialNumber: string;
  productName: string;
  driver: "libusb0" | "libusb";
  configurations: USBConfiguration[];
}

export interface DesktopHostRequest {
  modId: string;
  version: string;
  sourceUrl: string;
  tag: string;
  host: HostDecl;
  serial?: string;
  allowUntrusted?: boolean;
}

export interface DesktopBridge {
  app: {
    version: string;
    platform: string;
    arch: string;
    info(): Promise<{ version: string; platform: string; arch: string }>;
    openExternal(url: string): Promise<void>;
  };
  site: {
    info(): Promise<SiteCacheInfo>;
    checkUpdate(): Promise<SiteUpdateResult>;
    applyUpdate(): Promise<void>;
  };
  updater: {
    status(): Promise<ShellUpdateStatus>;
    check(): Promise<ShellUpdateStatus>;
    install(): Promise<void>;
  };
  usb: {
    linkOpen(): Promise<{ id: string } | null>;
    linkSend(id: string, data: Uint8Array): Promise<void>;
    linkRecv(id: string): Promise<Uint8Array>;
    linkClose(id: string): Promise<void>;
    dumlList(): Promise<DesktopDumlDeviceInfo[]>;
    dumlOpen(id: string): Promise<void>;
    dumlClaim(id: string, iface: number): Promise<void>;
    dumlRelease(id: string, iface: number): Promise<void>;
    dumlSelectConfig(id: string, cfg: number): Promise<void>;
    dumlTransferOut(id: string, ep: number, data: Uint8Array): Promise<number>;
    dumlTransferIn(id: string, ep: number, len: number): Promise<Uint8Array>;
    dumlClearHalt(id: string, dir: USBDirection, ep: number): Promise<void>;
    dumlClose(id: string): Promise<void>;
  };
  host: {
    status(req: { modId: string; version: string; host?: HostDecl }): Promise<PanelHostStatus>;
    startCompanion(req: DesktopHostRequest): Promise<{ url: string; embedUrl: string }>;
    stopCompanion(modId: string): Promise<void>;
    callModule(req: DesktopHostRequest & { method: string; params: unknown }): Promise<unknown>;
  };
}

declare global {
  interface Window {
    tgDesktop?: DesktopBridge;
  }
}

export function getDesktopBridge(): DesktopBridge | null {
  if (typeof window === "undefined") return null;
  return window.tgDesktop ?? null;
}

/** Open a control-link Pipe through the Electron main process (per-interface WinUSB/koffi on Windows). */
export async function desktopLinkPipe(bridge: DesktopBridge): Promise<Pipe | null> {
  const opened = await bridge.usb.linkOpen();
  if (!opened) return null;
  const { id } = opened;
  return {
    send: (data) => bridge.usb.linkSend(id, data),
    recv: () => bridge.usb.linkRecv(id),
    close: () => bridge.usb.linkClose(id),
  };
}

/** Wrap a desktop IPC DUML device (e.g. DJI Assistant's libusb0.sys on Windows) as a USBDevice. */
export function desktopDumlUsb(bridge: DesktopBridge): USB {
  const wrap = (info: DesktopDumlDeviceInfo): USBDevice => {
    let opened = false;
    let activeConfig: USBConfiguration | null = info.configurations[0] ?? null;
    const dev = {
      get vendorId() { return info.vid; },
      get productId() { return info.pid; },
      get serialNumber() { return info.serialNumber; },
      get productName() { return info.productName; },
      get manufacturerName() { return "DJI"; },
      get opened() { return opened; },
      get configuration() { return activeConfig; },
      get configurations() { return info.configurations; },
      async open() { await bridge.usb.dumlOpen(info.id); opened = true; },
      async close() { await bridge.usb.dumlClose(info.id); opened = false; },
      async selectConfiguration(v: number) {
        await bridge.usb.dumlSelectConfig(info.id, v);
        activeConfig = info.configurations.find((c) => c.configurationValue === v) ?? activeConfig;
      },
      claimInterface: (n: number) => bridge.usb.dumlClaim(info.id, n),
      releaseInterface: (n: number) => bridge.usb.dumlRelease(info.id, n),
      async transferOut(ep: number, data: BufferSource): Promise<USBOutTransferResult> {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const bytesWritten = await bridge.usb.dumlTransferOut(info.id, ep, bytes);
        return { bytesWritten, status: "ok" };
      },
      async transferIn(ep: number, len: number): Promise<USBInTransferResult> {
        const bytes = await bridge.usb.dumlTransferIn(info.id, ep, len);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return { data: new DataView(copy.buffer), status: "ok" };
      },
      clearHalt: (dir: USBDirection, ep: number) => bridge.usb.dumlClearHalt(info.id, dir, ep),
    };
    return dev as unknown as USBDevice;
  };
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  return {
    getDevices: async () => (await bridge.usb.dumlList()).map(wrap),
    async requestDevice() {
      const ds = await bridge.usb.dumlList();
      if (!ds.length) throw new Error("no DJI device found over desktop USB");
      return wrap(ds[0]);
    },
    addEventListener(type: string, cb: EventListenerOrEventListenerObject | null) {
      if (!cb) return;
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(cb);
    },
    removeEventListener(type: string, cb: EventListenerOrEventListenerObject | null) {
      if (!cb) return;
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent: () => true,
    onconnect: null,
    ondisconnect: null,
  } as unknown as USB;
}
