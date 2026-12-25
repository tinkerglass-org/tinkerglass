// The control protocol over ADB: the host runs its own bundle's core.link on the goggles
// (`tinkerglass_link --socket <name>`, in the temp folder) and speaks the same frames on its
// abstract socket (adb forward, or WebADB's own socket) as on the USB mode's control interfaces.
// The server is always the host's version, so there is no protocol to match; it works with
// nothing installed, a broken install or an older one. It makes SELinux permissive before it
// serves, and refuses with `enforcing` (exit 3) when that does not take.
import { backendOf } from "./backend.ts";
import type { Bundle } from "./bundle.ts";
import { device, g2Root, type FirmwareInfo } from "./contract.ts";
import { pushFile, shOk, shq, type Device } from "./device.ts";
import { ControlLink, type Role } from "./link.ts";
import { StaysEnforcing, prepareG2Selinux, requireSupportedPlatform } from "./selinux.ts";

/** The server program of a bundle and its sha256 (from the bundle's file list). */
export interface Server { data: Uint8Array; sha256: string }

export function serverOf(bundle: Bundle): Server {
  const path = device.files.link;
  const entry = [...bundle.meta.runtime.files, ...bundle.meta.mods.flatMap((m) => m.files)].find((f) => f.path === path);
  const data = bundle.files.get(path);
  if (!entry || !data) throw new Error(`the bundle ${bundle.meta.version} has no ${path}`);
  return { data, sha256: entry.sha256 };
}

/** Where a server lives on the goggles: one folder per build, so hosts of other versions keep theirs.
 *  The Goggles 2 data layout has no /data/tinkerglass tree before the first install, so its server
 *  goes directly into the existing ADB shell's tmp folder. */
export const serverPath = (sha256: string, fw?: FirmwareInfo | null) =>
  backendOf(fw).kind === "data"
    ? `${device.paths.shell_tmp}/tinkerglass_link-${sha256.slice(0, 16)}`
    : `${device.paths.tmp}/host-${sha256.slice(0, 16)}/tinkerglass_link`;

const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Push the server unless this build is there intact (under another name first, so an upload that
 *  was cut off is never run), start it and say hello. The server empties the temp folder of an
 *  earlier boot when it starts (tgc_tmp_dir), keeping itself, and removes other builds' copies:
 *  so nothing else of ours is written there before it runs. */
export async function connectAdb(dev: Device, server: Server, role: Role, client: string): Promise<ControlLink> {
  if (!dev.connectServer) throw new Error(`${dev.label}: cannot reach a server on the goggles`);
  // An unknown model or unverified Goggles 2 build stays read-only: nothing is pushed or started.
  if (dev.firmware) requireSupportedPlatform(dev.firmware);
  // Goggles 2 is made permissive through its build-scoped kernel word before the server starts;
  // the server's own switch for the same build stays as the C side of the same check.
  if (dev.firmware?.platform === g2Root.platform && dev.firmware.platformSupported)
    await prepareG2Selinux(dev, dev.firmware).catch(() => false);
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
    if (/(^|[\s:])enforcing\s*$/.test(e instanceof Error ? e.message : String(e))) throw new StaysEnforcing(dev.firmware);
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
