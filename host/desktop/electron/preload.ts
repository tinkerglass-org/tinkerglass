// Electron preload script (bundled to CJS by host/desktop/build.mjs).
// Exposes only the narrow, typed window.tgDesktop IPC surface to the renderer.
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("tgDesktop", {
  app: {
    version: process.env.npm_package_version ?? "0.0.0",
    platform: process.platform,
    arch: process.arch,
    info: () => ipcRenderer.invoke("app:info"),
    openExternal: (url: string) => ipcRenderer.invoke("app:openExternal", url),
  },
  site: {
    info: () => ipcRenderer.invoke("site:info"),
    checkUpdate: () => ipcRenderer.invoke("site:checkUpdate"),
    applyUpdate: () => ipcRenderer.invoke("site:applyUpdate"),
  },
  updater: {
    status: () => ipcRenderer.invoke("updater:status"),
    check: () => ipcRenderer.invoke("updater:check"),
    install: () => ipcRenderer.invoke("updater:install"),
  },
  usb: {
    linkOpen: () => ipcRenderer.invoke("usb:linkOpen"),
    linkSend: (id: string, data: Uint8Array) => ipcRenderer.invoke("usb:linkSend", id, data),
    linkRecv: (id: string) => ipcRenderer.invoke("usb:linkRecv", id),
    linkClose: (id: string) => ipcRenderer.invoke("usb:linkClose", id),
    dumlList: () => ipcRenderer.invoke("usb:dumlList"),
    dumlOpen: (id: string) => ipcRenderer.invoke("usb:dumlOpen", id),
    dumlSelectConfig: (id: string, cfg: number) => ipcRenderer.invoke("usb:dumlSelectConfig", id, cfg),
    dumlClaim: (id: string, iface: number) => ipcRenderer.invoke("usb:dumlClaim", id, iface),
    dumlRelease: (id: string, iface: number) => ipcRenderer.invoke("usb:dumlRelease", id, iface),
    dumlTransferOut: (id: string, ep: number, data: Uint8Array) => ipcRenderer.invoke("usb:dumlTransferOut", id, ep, data),
    dumlTransferIn: (id: string, ep: number, len: number) => ipcRenderer.invoke("usb:dumlTransferIn", id, ep, len),
    dumlClearHalt: (id: string, dir: string, ep: number) => ipcRenderer.invoke("usb:dumlClearHalt", id, dir, ep),
    dumlClose: (id: string) => ipcRenderer.invoke("usb:dumlClose", id),
  },
  host: {
    status: (req: unknown) => ipcRenderer.invoke("host:status", req),
    startCompanion: (req: unknown) => ipcRenderer.invoke("host:startCompanion", req),
    stopCompanion: (modId: string) => ipcRenderer.invoke("host:stopCompanion", modId),
    callModule: (req: unknown) => ipcRenderer.invoke("host:callModule", req),
  },
});
