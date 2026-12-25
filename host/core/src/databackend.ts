// The backend of the Goggles 2 (see backend.ts): a data-only runtime under /data/tinkerglass, no
// /vendor writes, no RAM try and no tinkerglass USB mode. Installs, uninstalls, starts and boot
// start go through the control protocol (LinkGoggles) like the versioned layout; the host's server
// over ADB is the transport. A first install with Sounds defaults it to Off / Apply to all when no
// sounds.conf exists yet, as on the old data-only runtime.
import type { Backend, HostOpts } from "./backend.ts";
import { device, platformName, type FirmwareInfo } from "./contract.ts";
import { Code, LinkError } from "./link.ts";
import { install, reloadSession, setBootMode, startSession, type BootMode, type InstallOpts, type SessionOpts } from "./install.ts";

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

const PARTS = { ram: false, usbMode: false, rollback: true, kind: "data" } as const;

export const dataBackend = (fw: FirmwareInfo): Backend => {
  const name = platformName(fw.platform);
  return {
    ownPaths: [device.paths.data_root],
    async installBytes(plan) {
      const index = new TextEncoder().encode(plan.index).length;
      return { vendor: 0, data: plan.files.reduce((sum, f) => sum + f.data.length, index) };
    },
    ...PARTS,
    currentDir: device.paths.data_current,

    async install(g, bundle, sel, opts) {
      if (opts.target === "ram")
        throw new Error(`a RAM install is not supported on the ${name} data-only runtime; install persistently under /data/tinkerglass`);
      return install(g, bundle, sel, {
        ...opts,
        firmware: fw,
        usbSwitch: false,
        writeNote: "installing: writing under /data/tinkerglass",
        onCommitted: async (g, plan, o) => {
          if (!plan.mods.some((m) => m.manifest.id === "sounds")) return;
          const cfg = `${device.paths.config}/sounds.conf`;
          let exists: boolean;
          try {
            exists = (await g.link.readFile(cfg, 0, 1)).exists;
          } catch (e) {
            o.log(`warning: could not check the Sounds settings: ${message(e)}`);
            return;
          }
          if (exists) return;
          try {
            await g.link.setConfig("sounds", { sound: "Off", all: "1" }, false);
          } catch (e) {
            o.log(`warning: could not default Sounds to Off: ${message(e)}`);
          }
        },
      });
    },

    start: (g, o) => startSession(g, o),
    reload: (g, o) => reloadSession(g, o),

    async setBootMode(g, mode: BootMode, o) {
      if (mode === "on" && !fw.bootStart)
        throw new Error(`start at power-on is not possible on firmware ${fw.version ?? "unknown"}: ${fw.bootStartNote ?? "untested"}`);
      return setBootMode(g, mode, o.detail);
    },

    async uninstall(g, purge, o: SessionOpts & HostOpts) {
      const { log } = o;
      log(`${purge ? "removing tinkerglass, its settings and data" : "removing tinkerglass (settings and data are kept)"}: removing versions under /data/tinkerglass (no /vendor writes)…`);
      let r;
      try {
        r = await g.link.uninstall(purge, o.detail);
      } catch (e) {
        if (e instanceof LinkError && e.code === Code.NOT_INSTALLED) {
          log("nothing installed");
          return { left: null, status: await g.status().catch(() => null) };
        }
        throw e;
      }
      log(`${r.message}; the stock UI is running`);
      const left = r.uninstalled?.left ?? null;
      if (left)
        log(`${left} old version(s) were still in use and stay under /data/tinkerglass. They no longer run and are never started again; the next install deletes them.`);
      return { left, status: await g.status().catch(() => null) };
    },
  };
};
