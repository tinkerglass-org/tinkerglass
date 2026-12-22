// Thin Electron main process: serves the offline-first cached web UI over loopback HTTP,
// auto-grants DJI WebUSB devices (VID 0x2CA3), exposes DesktopBridgeController over IPC,
// manages the tray icon, and cleans up USB handles and companions on exit.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { app, BrowserWindow, Menu, nativeImage, ipcMain, session, shell, Tray } from "electron";
import { device } from "../../core/src/contract.ts";
import { DesktopBridgeController, type DesktopShellUpdater, type ShellUpdateStatus } from "../src/bridge.ts";
import { extractCliArgs } from "../src/cli-shim.ts";
import { applySiteUpdate } from "../src/site-cache.ts";

// Bundled to CJS (`desktop-main.cjs`) where __dirname is provided by Node.
const APP_ROOT = resolve(__dirname, "..");

const isAppArg = Boolean(process.defaultApp) || (process.argv.length > 1 && resolve(process.argv[1]) === APP_ROOT);
const cliArgs = extractCliArgs(process.argv, isAppArg);
if (cliArgs !== null) {
  const r = spawnSync(process.execPath, [join(APP_ROOT, "dist/tg.js"), ...cliArgs], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: "inherit",
  });
  process.exit(r.status ?? 1);
}

const BUNDLED_SITE = join(APP_ROOT, "site");
const SITE_CACHE = join(app.getPath("userData"), "site-cache");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".zip": "application/zip",
};

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let httpServer: Server | null = null;
let quitting = false;
let siteRoot = BUNDLED_SITE;
let shellUpdateState: ShellUpdateStatus = { state: "idle" };
let autoUpdaterRef: {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
} | null = null;

const shellUpdater: DesktopShellUpdater = {
  status: () => shellUpdateState,
  async check() {
    if (!app.isPackaged || !autoUpdaterRef) return shellUpdateState;
    shellUpdateState = { state: "checking" };
    try {
      await autoUpdaterRef.checkForUpdates();
    } catch (e) {
      shellUpdateState = { state: "error", error: e instanceof Error ? e.message : String(e) };
    }
    return shellUpdateState;
  },
  async install() {
    if (autoUpdaterRef && shellUpdateState.state === "downloaded") {
      quitting = true;
      autoUpdaterRef.quitAndInstall();
    }
  },
};

async function initAutoUpdater(): Promise<void> {
  if (!app.isPackaged) return;
  try {
    const mod = await import("electron-updater") as { autoUpdater?: typeof autoUpdaterRef };
    if (!mod.autoUpdater) return;
    autoUpdaterRef = mod.autoUpdater;
    autoUpdaterRef.autoDownload = true;
    autoUpdaterRef.autoInstallOnAppQuit = true;
    autoUpdaterRef.on("update-available", (info: unknown) => {
      const version = (info as { version?: string } | undefined)?.version;
      shellUpdateState = { state: "available", ...(version ? { version } : {}) };
    });
    autoUpdaterRef.on("update-downloaded", (info: unknown) => {
      const version = (info as { version?: string } | undefined)?.version;
      shellUpdateState = { state: "downloaded", ...(version ? { version } : {}) };
    });
    autoUpdaterRef.on("error", (err: unknown) => {
      shellUpdateState = { state: "error", error: err instanceof Error ? err.message : String(err) };
    });
  } catch {
    autoUpdaterRef = null;
  }
}

const controller = new DesktopBridgeController({
  appVersion: app.getVersion(),
  bundledSiteDir: BUNDLED_SITE,
  siteCacheDir: SITE_CACHE,
  openExternal: (url) => shell.openExternal(url),
  shellUpdater,
  onSiteChanged: () => {
    siteRoot = controller.activeSite().activeDir;
    mainWindow?.reload();
  },
});

function resolveStaticFile(root: string, urlPath: string): string | null {
  const clean = decodeURIComponent(urlPath.split("?")[0] ?? "/");
  if (clean.includes("\0")) return null;
  const relPath = clean.replace(/^\/+/, "");
  const tryPaths = relPath ? [join(root, relPath), join(root, relPath, "index.html")] : [join(root, "index.html")];
  for (const candidate of tryPaths) {
    const rel = relative(resolve(root), resolve(candidate));
    if (rel.startsWith("..") || isAbsolute(rel)) return null;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  const fallback = join(root, "index.html");
  return existsSync(fallback) ? fallback : null;
}

function startStaticServer(): Promise<string> {
  return new Promise((ok, fail) => {
    siteRoot = controller.activeSite().activeDir;
    const srv = createServer((req, res) => {
      const file = resolveStaticFile(siteRoot, req.url ?? "/");
      if (!file) { res.writeHead(404); res.end("not found"); return; }
      const ext = extname(file).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME[ext] ?? "application/octet-stream",
        "Cache-Control": file.endsWith(".html") ? "no-store" : "public, max-age=3600",
      });
      res.end(readFileSync(file));
    });
    srv.on("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") { fail(new Error("failed to bind loopback server")); return; }
      httpServer = srv;
      ok(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function registerUsbPermissions(): void {
  const ses = session.defaultSession;
  ses.setDevicePermissionHandler((details) => {
    if (details.deviceType !== "usb") return false;
    return details.device.vendorId === device.usb.vid;
  });
  ses.on("select-usb-device", (event, details, callback) => {
    event.preventDefault();
    const match = details.deviceList.find((d) => d.vendorId === device.usb.vid);
    callback(match ? match.deviceId : "");
  });
}

function loadAppIcon(): Electron.NativeImage {
  const candidates = [
    join(controller.activeSite().activeDir, "icons/icon-192.png"),
    join(BUNDLED_SITE, "icons/icon-192.png"),
    join(BUNDLED_SITE, "icons/icon-512.png"),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const img = nativeImage.createFromPath(file);
    if (!img.isEmpty()) return img;
  }
  return nativeImage.createEmpty();
}

function setupTray(): void {
  const icon = loadAppIcon();
  const trayIcon = icon.isEmpty() ? icon : icon.resize({ width: 24, height: 24 });
  tray = new Tray(trayIcon);
  tray.setToolTip("tinkerglass");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open tinkerglass", click: () => { mainWindow?.show(); mainWindow?.focus(); } },
    { type: "separator" },
    { label: "Quit", click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on("click", () => { mainWindow?.show(); mainWindow?.focus(); });
}

function createWindow(url: string): BrowserWindow {
  const icon = loadAppIcon();
  const win = new BrowserWindow({
    width: 1200,
    height: 820,
    title: "tinkerglass",
    ...(icon.isEmpty() ? {} : { icon }),
    webPreferences: {
      preload: join(__dirname, "desktop-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//.test(target)) void shell.openExternal(target);
    return { action: "deny" };
  });

  win.on("close", (e) => {
    if (!quitting && controller.hostRuntime.activePorts().length > 0) {
      e.preventDefault();
      win.hide();
    }
  });

  void win.loadURL(`${url}/app/`);
  return win;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    // Promote any previously verified pending site update before serving the UI.
    applySiteUpdate(SITE_CACHE);
    for (const [channel, handler] of Object.entries(controller.handlers())) {
      ipcMain.handle(channel, (_event, ...args: unknown[]) => handler(...args));
    }
    registerUsbPermissions();
    setupTray();
    const url = await startStaticServer();
    mainWindow = createWindow(url);
    void controller.handlers()["site:checkUpdate"]();
    await initAutoUpdater();
    void shellUpdater.check();
  }).catch((err) => {
    console.error("tinkerglass desktop failed to start:", err);
    app.quit();
  });

  app.on("before-quit", (e) => {
    if (quitting) return;
    quitting = true;
    e.preventDefault();
    httpServer?.close();
    void controller.closeAll().finally(() => app.exit(0));
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && controller.hostRuntime.activePorts().length === 0) {
      app.quit();
    }
  });
}
