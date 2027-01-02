// Device over the system `adb` binary (platform-tools). Works next to a
// running adb server and `adb shell` in another terminal.
import { execFile, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createReadStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectPlatform, type FirmwareInfo } from "../../core/src/contract.ts";
import { parseRc, sleep, wrapRc, type Device, type ShellResult } from "../../core/src/device.ts";
import type { Pipe } from "../../core/src/link.ts";
import { connected, platformUnsupported } from "../../core/src/selinux.ts";

const adbBin = () => process.env.ADB ?? "adb";
export const BOOT_ID = "/proc/sys/kernel/random/boot_id";
/** For the calls that look for the goggles: an adb that hangs must not hold up a reconnect for two minutes. Its server may have to
 *  start first. */
const LOOK_MS = 20_000;
/** For one question to a device that may be no goggles. */
const ASK_MS = 3000;

function adb(args: string[], opts: { input?: Uint8Array; binary?: boolean; timeoutMs?: number } = {}): Promise<{ out: Buffer; err: string; code: number }> {
  return new Promise((resolve) => {
    const p = execFile(adbBin(), args, { encoding: "buffer", maxBuffer: 64 << 20, timeout: opts.timeoutMs ?? 120_000 }, (e, out, err) => {
      const code = e ? (typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : -1) : 0;
      const late = (e as { killed?: boolean } | null)?.killed ? "adb did not answer in time" : "";
      resolve({ out: out as Buffer, err: (err as Buffer).toString() || late, code });
    });
    if (opts.input) p.stdin?.end(Buffer.from(opts.input));
  });
}

/** The goggles' server as a control protocol pipe: its socket (connected by the caller) carries the
 *  frames, `shell` is the process that started it (ADB's shell; in tests the server itself), whose
 *  stdout said it was ready. Fails once either ends (with the end of the shell's output); closing
 *  it closes both, which ends the server. */
export function socketPipe(sock: Socket, shell: ChildProcessWithoutNullStreams, what: string, onClose?: () => void): Pipe {
  const chunks: Uint8Array[] = [];
  let ended: Error | null = null, wake: (() => void) | null = null, said = "";
  let shellGone: string | null = null;
  const end = (why: string) => { ended ??= new Error(`${why}${said.trim() ? `: ${said.trim()}` : ""}`); wake?.(); };
  sock.on("data", (c: Buffer) => { chunks.push(new Uint8Array(c)); wake?.(); });
  // "close" comes after the last data: what the server sent before it ended is read first
  sock.on("close", () => end(shellGone ?? `${what} closed the connection`));
  sock.on("error", (e) => end(`${what}: ${e.message}`));
  const collect = (c: Buffer) => { said = (said + c.toString()).slice(-400); };
  shell.stdout.on("data", collect);
  shell.stderr.on("data", collect);
  // the server's last frames (a refusal's Welcome and Closing) can still be on their way through
  // ADB's forward when the shell ends: the socket gets a moment to deliver them
  shell.on("close", (code, sig) => {
    shellGone = `${what} ended (${sig ?? `exit ${code}`})`;
    if (sock.destroyed) { end(shellGone); return; }
    setTimeout(() => { end(shellGone!); sock.destroy(); }, 1000).unref();
  });
  shell.on("error", (e) => end(`${what}: ${e.message}`));
  shell.stdin.on("error", () => {});
  return {
    send: (d) => new Promise<void>((ok, fail) => {
      if (ended) { fail(ended); return; }
      sock.write(d, (e) => (e ? fail(ended ?? e) : ok()));
    }),
    async recv() {
      while (!chunks.length) {
        if (ended) throw ended;
        await new Promise<void>((ok) => { wake = ok; });
        wake = null;
      }
      return chunks.shift()!;
    },
    async close() {
      sock.destroy();
      shell.stdin.end();
      if (shell.exitCode === null && shell.signalCode === null) setTimeout(() => shell.kill(), 1000).unref();
      onClose?.();
    },
  };
}

/** Resolves once the process printed `line` on its stdout; fails when it ends first or after
 *  `timeoutMs` (with what it said). */
export function readyLine(p: ChildProcessWithoutNullStreams, line: string, timeoutMs: number, what: string): Promise<void> {
  return new Promise((ok, fail) => {
    let out = "", err = "";
    const done = (e?: Error) => {
      clearTimeout(t);
      p.stdout.off("data", onOut);
      p.off("close", onClose);
      if (e) fail(e); else ok();
    };
    const said = () => (err + out).trim().slice(-400);
    const onOut = (c: Buffer) => { out += c.toString(); if (out.split(/\r?\n/).includes(line)) done(); };
    const onClose = (code: number | null, sig: string | null) => done(new Error(`${what} ended before it was ready (${sig ?? `exit ${code}`})${said() ? `: ${said()}` : ""}`));
    // a program that cannot start says so with "error" (and maybe no "close"); kept on: a late one would throw
    p.on("error", (e) => done(new Error(`${what} could not start: ${e.message}`)));
    const t = setTimeout(() => done(new Error(`${what} was not ready within ${timeoutMs / 1000} s${said() ? `: ${said()}` : ""}`)), timeoutMs);
    p.stdout.on("data", onOut);
    p.stderr.on("data", (c: Buffer) => { err = (err + c.toString()).slice(-400); });
    p.on("close", onClose);
  });
}

export function adbAvailable(): boolean {
  return spawnSync(adbBin(), ["version"], { encoding: "utf8" }).status === 0;
}

/** End the adb server. After the goggles re-enumerate on USB (the ADB switch), the server can keep
 *  the old transport and report the new device as offline until it is restarted. */
export async function adbKillServer(): Promise<void> {
  await adb(["kill-server"]);
}

/** One line of `adb devices -l`; adb leaves out what it does not know (a port over TCP or on Windows, all but the state
 *  for a device that is offline or not authorized). */
export interface AdbEntry { serial: string; state: string; usb?: string; product?: string; model?: string; device?: string }

/** Throws when adb cannot list: that is not the same as no device. */
export async function adbDevices(): Promise<AdbEntry[]> {
  const r = await adb(["devices", "-l"], { timeoutMs: LOOK_MS });
  if (r.code !== 0) throw new Error(`adb devices failed: ${r.err.trim().slice(-200) || `exit ${r.code}`}`);
  return r.out.toString().split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 2).map(([serial, state, ...rest]) => {
    const field = (key: string) => rest.find((w) => w.startsWith(`${key}:`))?.slice(key.length + 1);
    return { serial, state, usb: rest.find((w) => w.startsWith("usb:")), product: field("product"), model: field("model"), device: field("device") };
  });
}

/** The goggles among the ADB devices: by their product, else those adb says nothing about. Never a phone next to them, or alone. */
export function gogglesAmong(devs: AdbEntry[]): AdbEntry[] {
  const known = devs.filter((d) => detectPlatform(d.device, d.product));
  return known.length ? known : devs.filter((d) => !d.device && !d.product);
}

const adbName = (d: AdbEntry) => `${d.model ?? d.device ? `${d.model ?? d.device} ` : ""}${d.serial}${d.usb ? ` at ${d.usb}` : ""}`;

/** How `adb -s` takes one of them: two goggles can report the same (placeholder) serial, and only the port tells them apart. */
const adbSelector = (d: AdbEntry, all: AdbEntry[]) => (d.usb && all.some((o) => o !== d && o.serial === d.serial) ? d.usb : d.serial);

export class AdbDevice implements Device {
  readonly label: string;
  readonly serial: string | undefined;
  /** set by selinux.ts `connected` */
  firmware!: FirmwareInfo;
  private readonly sel: string[];

  constructor(serial?: string) {
    this.serial = serial;
    this.sel = serial ? ["-s", serial] : [];
    this.label = serial ? `adb ${serial}` : "adb";
  }

  /** The serial adb knows these goggles by, which over USB is the device's own serial number. */
  async usbSerial(): Promise<string | undefined> {
    if (this.serial) return this.serial;
    const s = (await adb(["get-serialno"])).out.toString("utf8").trim();
    return s && s !== "unknown" ? s : undefined;
  }

  async sh(cmd: string, timeoutMs?: number): Promise<ShellResult> {
    const r = await adb([...this.sel, "shell", wrapRc(cmd)], { timeoutMs });
    if (r.code !== 0 && !r.out.length) throw new Error(`adb: ${r.err.trim() || "failed"}`);
    const reply = parseRc(r.out.toString("utf8"));
    return r.code === 0 ? reply : { out: reply.out, code: -1 };
  }

  async push(path: string, data: Uint8Array): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "tg-push-"));
    try {
      const f = join(dir, "f");
      writeFileSync(f, data);
      const r = await adb([...this.sel, "push", f, path]);
      if (r.code !== 0) throw new Error(`adb push ${path}: ${r.err.trim() || r.out.toString().trim()}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async pull(path: string): Promise<Uint8Array> {
    const dir = mkdtempSync(join(tmpdir(), "tg-pull-"));
    try {
      const f = join(dir, "f");
      const r = await adb([...this.sel, "pull", path, f]);
      if (r.code !== 0) throw new Error(`adb pull ${path}: ${r.err.trim() || r.out.toString().trim()}`);
      return new Uint8Array(readFileSync(f));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async pullStream(path: string, onChunk: (chunk: Uint8Array) => void | Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "tg-pull-"));
    try {
      const f = join(dir, "f");
      const r = await adb([...this.sel, "pull", path, f], { timeoutMs: 600_000 });
      if (r.code !== 0) throw new Error(`adb pull ${path}: ${r.err.trim() || r.out.toString().trim()}`);
      for await (const chunk of createReadStream(f, { highWaterMark: 256 * 1024 })) {
        const buf = chunk as Buffer;
        if (buf.length) await onChunk(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The server runs in `adb shell -T` (kept open: its stdin ending ends the server); the frames go
   *  through `adb forward` to its abstract socket, not through adb's stdio, which Windows'
   *  adb.exe translates as text. A Goggles 2 (Android 9 adbd) only allocates a pty: retry without
   *  `-T` when adb reports that, as its socket still carries the frames. */
  async connectServer(cmd: string, ready: string, socket: string, timeoutMs: number): Promise<Pipe> {
    const what = "the goggles' server";
    const start = async (pty: boolean) => {
      const shell = spawn(adbBin(), [...this.sel, "shell", ...(pty ? [] : ["-T"]), cmd], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      const stop = () => { shell.stdin.end(); setTimeout(() => shell.kill(), 1000).unref(); };
      try {
        await readyLine(shell, ready, timeoutMs, what);
      } catch (e) { stop(); throw e; }
      return { shell, stop };
    };
    let shell: ChildProcessWithoutNullStreams;
    let stop: () => void;
    try {
      ({ shell, stop } = await start(false));
    } catch (e) {
      if (!/only supports allocating a pty/i.test(e instanceof Error ? e.message : String(e))) throw e;
      ({ shell, stop } = await start(true));
    }
    const fwd = await adb([...this.sel, "forward", "tcp:0", `localabstract:${socket}`], { timeoutMs });
    const port = Number(fwd.out.toString().trim());
    if (fwd.code !== 0 || !Number.isInteger(port) || port <= 0) {
      stop();
      throw new Error(`adb forward to ${what}: ${fwd.err.trim() || fwd.out.toString().trim() || `exit ${fwd.code}`}`);
    }
    const unforward = () => { void adb([...this.sel, "forward", "--remove", `tcp:${port}`], { timeoutMs: 10_000 }); };
    const sock = connect({ host: "127.0.0.1", port });
    sock.setNoDelay(true);
    try {
      await new Promise<void>((ok, fail) => { sock.once("connect", ok); sock.once("error", fail); });
    } catch (e) { sock.destroy(); unforward(); stop(); throw new Error(`${what} through adb forward: ${(e as Error).message}`); }
    return socketPipe(sock, shell, what, unforward);
  }

  async reconnect(): Promise<void> {
    await adb([...this.sel, "wait-for-device"], { timeoutMs: 20_000 });
    await sleep(500);
  }
}

/** The connected goggles, or those named by --serial / $ANDROID_SERIAL. SELinux stays as it is: the host's server switches it when
 *  it starts (adblink.ts). `platformHint`: what the DUML handshake said, for goggles whose properties do not say. `boot`: the boot
 *  ID of the goggles this command already works with, which tells them from others that were plugged in meanwhile; null when it
 *  works with some but could not read it: then only a device that is alone, or named, can be taken for them. */
export async function connectDevice(serial?: string, platformHint?: string, boot?: string | null): Promise<AdbDevice> {
  if (!adbAvailable()) throw new Error("adb not found: install Android platform-tools (or set $ADB)");
  const want = serial ?? process.env.ANDROID_SERIAL;
  const ready = (await adbDevices()).filter((d) => d.state === "device");
  // adb can know a device and say nothing about it (a Goggles 2 next to a Goggles 3): then the device says what it is
  const devs = await Promise.all(ready.map(async (d) => d.product || d.device ? d
    : { ...d, device: await new AdbDevice(adbSelector(d, ready)).sh("getprop ro.product.device", ASK_MS).then((r) => r.out.trim() || undefined, () => undefined) }));
  const bootOf = (selector: string) => new AdbDevice(selector).sh(`cat ${BOOT_ID}`, LOOK_MS).then((r) => r.out.trim(), () => "");
  const open = async (selector: string) => {
    // also of the only one left: nothing may be set up on goggles this command does not work with
    if (boot && (await bootOf(selector)) !== boot) throw new Error("the goggles connected at the start are not on ADB");
    const dev = new AdbDevice(selector);
    await connected(dev, platformHint);
    if (dev.firmware && !dev.firmware.platformSupported) process.stderr.write(`warning: ${platformUnsupported(dev.firmware)}\n`);
    return dev;
  };
  // `usb:<bus>-<port>` names one of two goggles with the same serial; adb takes it also where its list does not show it
  if (want && /^usb:[0-9]+-[0-9]+(\.[0-9]+)*$/.test(want)) {
    const r = await adb(["-s", want, "get-state"]);
    if (r.out.toString().trim() !== "device") throw new Error(`device ${want} not connected (adb devices)`);
    return open(want);
  }
  if (boot === null && !want && devs.length > 1)
    throw new Error(`which goggles this command began with is not known, and adb has ${devs.length} devices (${devs.map(adbName).join("; ")}): `
      + "connect only those goggles, or name them with --serial=<serial>");
  let found = want ? devs.filter((d) => d.serial === want) : gogglesAmong(devs);
  if (want && !found.length) throw new Error(`device ${want} not connected (adb devices)`);
  // goggles the handshake named whose product is none of the contract's: DJI's build property tells them from a phone, which
  // may be all adb lists while they are still coming back
  if (!found.length && platformHint) {
    const dji = await Promise.all(devs.map((d) => new AdbDevice(adbSelector(d, devs)).sh("getprop ro.dji.build.version", ASK_MS).then((r) => r.out.trim(), () => "")));
    found = devs.filter((_, i) => dji[i]);
  }
  if (!found.length) {
    throw new Error(`no ${devs.length ? "goggles among the ADB devices" : "ADB device"}: connect the goggles and run tg adb to enable ADB`
      + (devs.length ? `, or name it with --serial=<serial> (adb has ${devs.map(adbName).join(", ")})` : ""));
  }
  if (found.length > 1 && boot) {
    const boots = await Promise.all(found.map((d) => bootOf(adbSelector(d, devs))));
    const same = found.filter((_, i) => boots[i] === boot);
    found = same.length ? same : found.slice(0, 1);   // refused below
  }
  if (found.length > 1) {
    const rest = devs.filter((d) => !found.includes(d));
    throw new Error(`several goggles on ADB (${found.map(adbName).join("; ")}): --serial must name one (a usb:<bus>-<port> path does)`
      + (rest.length ? `; adb also has ${rest.map(adbName).join("; ")}` : ""));
  }
  return open(adbSelector(found[0], devs));
}
