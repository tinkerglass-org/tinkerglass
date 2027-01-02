// CLI control link over USB, on the lowest free link interface (as every host).
// Uses koffi + WinUSB on Windows (per-interface, avoiding libusb's whole-device open) and
// node-usb's WebUSB layer on Linux/macOS. Any failure returns null so the caller falls back to ADB.
import { device } from "../../core/src/contract.ts";
import { ControlLink, Role, connectLink, hasLink } from "../../core/src/link.ts";
import { LinkGoggles } from "../../core/src/goggles.ts";
import type { Reconnect } from "../../core/src/install.ts";
import { BOOT_ID } from "./adb.ts";
import { portPath } from "./usbpick.ts";
import { openWindowsLinkPipe } from "./winusb-pipe.ts";

const HELLO_CLOSE_MS = 1500;

/** Open a link interface of the goggles over USB and complete Hello. Returns null when the goggles
 *  are absent, not in tinkerglass USB mode, both link interfaces are held by other programs, or the
 *  protocol version does not match (caller falls back to ADB with its own server). Throws when two
 *  pairs are there and nothing tells which: `boot` is the boot ID of those this command works with. */
export async function connectCliUsb(client: string, boot?: string | null): Promise<ControlLink | null> {
  if (process.platform === "win32") {
    const pipe = await openWindowsLinkPipe().catch(() => null);
    if (!pipe) return null;
    const link = new ControlLink(pipe);
    try {
      await link.hello(Role.CLI, client);
      return link;
    } catch {
      await Promise.race([pipe.close().catch(() => {}), new Promise((r) => setTimeout(r, HELLO_CLOSE_MS))]);
      return null;
    }
  }

  let WebUSB: new (opts: { allowAllDevices: boolean }) => { getDevices(): Promise<USBDevice[]> };
  try {
    ({ WebUSB } = await import("usb") as typeof import("usb"));
  } catch {
    return null;
  }
  const webusb = new WebUSB({ allowAllDevices: true });
  let devs: USBDevice[];
  try {
    devs = (await webusb.getDevices())
      .filter((d) => d.vendorId === device.usb.vid && d.productId === device.usb.pid && hasLink(d));   // not a Goggles N3 next to them
  } catch {
    return null;
  }
  if (devs.length > 1 && !boot)
    throw new Error(`several goggles on USB (${devs.map((d) => `serial ${d.serialNumber}${portPath(d) ? `, ${portPath(d)}` : ""}`).join("; ")}): --serial must name one (a usb:<bus>-<port> path does)`);
  for (const dev of devs) {
    try {
      const link = await connectLink(dev, Role.CLI, client);
      if (devs.length === 1 || (await bootId(new LinkGoggles(link, "usb"))) === boot) return link;
      await link.close();
    } catch { /* the next pair, or ADB */ }
    try { if (dev.opened) await dev.close(); } catch { /* ignore */ }
  }
  return null;
}

export interface FallbackDeps {
  /** `boot`: on a reconnect, the boot ID of the goggles connected at the start (others may have been plugged in since), null when it could
   *  not be read */
  tryUsb: (boot?: string | null) => Promise<LinkGoggles | null>;
  connectAdb: (boot?: string | null) => Promise<LinkGoggles>;
  forceAdb?: boolean;
  /** Brief retries for USB after a session switch / handover on the same USB interface. */
  usbRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** A per-boot identity the goggles report through either transport. */
async function bootId(g: LinkGoggles): Promise<string | null> {
  try {
    const b = await g.readFile(BOOT_ID, 64);
    return b ? new TextDecoder().decode(b).trim() || null : null;
  } catch {
    return null;
  }
}

/** Connect via a USB link interface when allowed, falling back to ADB (same rule as the web app).
 *  Returns the link and a `reconnect` function that follows the same rule (ADB at once after a
 *  stop this host made), refusing a different goggles than the one connected at the start. */
export async function openCliGoggles(deps: FallbackDeps): Promise<{ g: LinkGoggles; reconnect: Reconnect }> {
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const openOnce = async (retries: number, adb = !!deps.forceAdb, boot?: string | null): Promise<LinkGoggles> => {
    if (!adb) {
      for (let i = 0; i <= retries; i++) {
        const usb = await deps.tryUsb(boot);
        if (usb && (!boot || (await bootId(usb)) === boot)) return usb;
        if (usb) { await usb.link.close().catch(() => {}); break; }   // another pair: these may still be on ADB
        if (i < retries) await sleep(1000);
      }
    }
    return deps.connectAdb(boot);
  };
  const g = await openOnce(0);
  const id = await bootId(g);
  const reconnect: Reconnect = async (o) => {
    const n = await openOnce(g.via === "usb" ? (deps.usbRetries ?? 3) : 0, !!deps.forceAdb || !!o?.ended, id);
    if (id) {
      const nid = await bootId(n);
      if (nid !== id) {
        await n.link.close().catch(() => {});
        throw new Error("the goggles that answered after the reconnect are not the ones connected at the start");
      }
    }
    return n;
  };
  return { g, reconnect };
}
