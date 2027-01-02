// The control protocol over ADB: the host runs its own bundle's core.link on the goggles
// (`tinkerglass_link --socket <name>`, in the temp folder) and speaks the same frames on its
// abstract socket (adb forward, or WebADB's own socket) as on the USB mode's control interfaces.
// The server is always the host's version, so there is no protocol to match; it works with
// nothing installed, a broken install or an older one.
// G2 checks the existing SELinux state without changing it. Other models request permissive
// mode before serving. The server refuses with "enforcing" (exit 3) when unavailable.
import type { Bundle } from "./bundle.ts";
import { device, firmware, type FirmwareInfo } from "./contract.ts";
import { pushFile, shOk, shq, type Device } from "./device.ts";
import { ControlLink, type Role } from "./link.ts";
import { makePermissive, permissiveState } from "./permissive.ts";
import { RuntimeRefusal, StaysEnforcing } from "./selinux.ts";

/** The server program of a bundle and its sha256 (from the bundle's file list). */
export interface Server { data: Uint8Array; sha256: string }

/** The server program of a bundle. */
export function serverOf(bundle: Bundle): Server {
  const path = device.files.link;
  const entry = [...bundle.meta.runtime.files, ...bundle.meta.mods.flatMap((m) => m.files)].find((f) => f.path === path);
  const data = bundle.files.get(path);
  if (!entry || !data) throw new Error(`the bundle ${bundle.meta.version} has no ${path}`);
  return { data, sha256: entry.sha256 };
}

/** A G2 first install cannot assume the app tree exists. Keep server builds separate. */
export const serverPath = (sha256: string, fw?: FirmwareInfo) => fw?.platform === firmware.g2.platform
  ? `${device.paths.shell_tmp}/tinkerglass_link-${sha256.slice(0, 16)}`
  : `${device.paths.tmp}/host-${sha256.slice(0, 16)}/tinkerglass_link`;

const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Capture diagnostics in the same shell reply. Never return raw device output. */
export async function g2RuntimeProbe(dev: Pick<Device, "sh">) {
  const state = await dev.sh("getenforce 2>&1");
  if (state.code === 0) {
    if (state.out.trim() === "Permissive") return { mode: "permissive", query: "ok" } as const;
    if (state.out.trim() === "Enforcing") return { mode: "enforcing", query: "ok" } as const;
  }
  const query = state.code < 0 ? "incomplete" : /permission denied/i.test(state.out) ? "denied"
    : state.code === 0 ? "invalid" : "failed";
  return { mode: "unreadable", query } as const;
}

export async function g2RuntimeMode(dev: Pick<Device, "sh">) {
  return (await g2RuntimeProbe(dev)).mode;
}

export function g2RuntimeReason(mode: Awaited<ReturnType<typeof g2RuntimeMode>>) {
  if (mode === "unreadable") return "The G2 did not report a valid SELinux mode. The live mode is unknown.";
  if (mode === "enforcing") return "The G2 reported SELinux Enforcing.";
  return "The G2 reported SELinux Permissive.";
}

/** Push the server unless this build is there intact (under another name first, so an upload that
 *  was cut off is never run), start it and say hello. The server empties the temp folder of an
 *  earlier boot when it starts (tgc_tmp_dir), keeping itself, and removes other builds' copies:
 *  so nothing else of ours is written there before it runs. */
export async function connectAdb(dev: Device, server: Server, role: Role, client: string, log: (s: string) => void = () => {}): Promise<ControlLink> {
  if (!dev.connectServer) throw new Error(`${dev.label}: cannot reach a server on the goggles`);
  if (dev.firmware?.platform === firmware.g2.platform) {
    if (!dev.firmware.platformSupported || dev.firmware.status !== "supported" || dev.firmware.installLayout !== "data")
      throw new Error("G2 has no verified data-only runtime for this build");
    const { mode, query } = await g2RuntimeProbe(dev);
    if (mode !== "permissive") {
      const reason = `G2 runtime unavailable. ${g2RuntimeReason(mode)}` +
        (query === "ok" ? "" : ` Mode query ${query}.`) + " No server uploaded or security settings changed.";
      if (query === "incomplete") throw new Error(reason);
      throw new RuntimeRefusal(reason);
    }
    // A serial can be shared by G2 and G3. Recheck the actual device, never only the
    // earlier model hint or a fallback product name, even if a cached server exists.
    const product = await dev.sh("getprop ro.product.device");
    if (product.code !== 0 || product.out.trim() !== firmware.g2.product)
      throw new Error("G2 device identity missing or changed. Refusing the control server.");
    const build = await dev.sh("getprop ro.dji.build.version");
    if (build.code !== 0 || !dev.firmware.build || build.out.trim() !== dev.firmware.build)
      throw new Error("G2 build missing or changed. Refusing the control server.");
  } else if (dev.firmware?.policy && (await permissiveState(dev)) !== "permissive") await makePermissive(dev, log);
  const bin = serverPath(server.sha256, dev.firmware);
  // checked, not just found: a damaged copy (a full disk, someone's test) would fail every read
  // until the next boot empties the folder
  const have = (await dev.sh(`[ -x ${shq(bin)} ] && sha256sum ${shq(bin)}`)).out.trim().split(/\s+/)[0];
  if (have !== server.sha256) {
    const part = `${bin}.${hex(4)}`;
    await pushFile(dev, part, server.data, 0o755);
    await shOk(dev, `mv -f ${shq(part)} ${shq(bin)}`);
  }
  const socket = `tinkerglass-${hex(8)}`;
  let pipe;
  try {
    pipe = await dev.connectServer(`${shq(bin)} --socket ${socket}`, `listening ${socket}`, socket, 15_000);
  } catch (e) {
    // the server's own refusal: its last line, before it exits
    if (/(^|[\s:])enforcing\s*$/.test(e instanceof Error ? e.message : String(e))) {
      // G2 uses the same refusal for a failed read and an enforcing result.
      if (dev.firmware?.platform === firmware.g2.platform)
        throw new RuntimeRefusal("G2 control server refused startup. Its SELinux check reported enforcing or unreadable.");
      throw new StaysEnforcing(dev.firmware);
    }
    throw e;
  }
  const link = new ControlLink(pipe);
  try {
    await link.hello(role, client, 10_000);
  } catch (e) {
    await pipe.close().catch(() => {});
    throw new Error(`the goggles' server over ADB: ${e instanceof Error ? e.message : e}`);
  }
  return link;
}
