// Device commands of `tg`. Each prints a short human answer, or with --json
// one JSON object; exit code 0 means success.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readBundle, type Bundle } from "../../core/src/bundle.ts";
import { device, devPath, firmwareFromBuild, firmwareInfo, type FirmwareInfo } from "../../core/src/contract.ts";
import { shq, sleep, type Device } from "../../core/src/device.ts";
import { tgd, isHealthy, log as tgdLog, status, suspect, type TgdStatus } from "../../core/src/tgd.ts";
import { bootStartText } from "../../core/src/bootstart.ts";
import { launchApp } from "../../core/src/apps.ts";
import { install, privileged, readStatus, reloadSession, setBootStart, setSafeMode, startSession, uninstall, writeConfig } from "../../core/src/install.ts";
import { isKey, KEYS, pressKeys, type KeyName } from "../../core/src/input.ts";
import { detectLegacy } from "../../core/src/legacy.ts";
import { configText, needsReload, parseConfig } from "../../core/src/manifest.ts";
import { defaultSelection } from "../../core/src/plan.ts";
import { encodePng } from "../../core/src/png.ts";
import { collectReport } from "../../core/src/report.ts";
import { screenshot } from "../../core/src/screen.ts";
import { sessionView } from "../../core/src/session.ts";
import { ensureEnforcing, ensurePermissive, kernelLog, selinuxMode } from "../../core/src/selinux.ts";
import { adbAvailable, adbDevices, connectDevice } from "./adb.ts";
import { build, findNdk } from "./build.ts";
import { ROOT, register, type Args, type Out } from "./registry.ts";
import { ciBundle } from "./web.ts";

const serial = (a: Args) => (typeof a.flags.get("serial") === "string" ? String(a.flags.get("serial")) : undefined);
const flagStr = (a: Args, k: string) => (typeof a.flags.get(k) === "string" ? String(a.flags.get(k)) : undefined);
/** Progress lines, each with the seconds since the command started (where the time goes). */
const T0 = Date.now();
const progress = (a: Args, out: Out) =>
  (a.json ? () => {} : (s: string) => out(`  ${((Date.now() - T0) / 1000).toFixed(1).padStart(5)}s ${s}`));
/** --permissive: leave SELinux permissive afterwards (every host operation otherwise ends enforcing, as after a boot) */
const permissive = (a: Args) => a.flags.has("permissive");

async function deviceFirmware(dev: Device): Promise<FirmwareInfo> {
  const b = (await dev.sh("getprop ro.dji.build.version")).out.trim();
  return firmwareInfo(firmwareFromBuild(b));
}

async function loadBundle(a: Args, out: Out): Promise<Bundle> {
  const file = flagStr(a, "bundle");
  if (file) return readBundle(new Uint8Array(readFileSync(file)), "local");
  // every built file only with --verbose; otherwise what changed in the tree and a summary
  const verbose = a.flags.has("verbose");
  const r = await build(ROOT, {
    experimental: a.flags.has("experimental"),
    log: a.json ? undefined : (s) => { if (verbose || s.startsWith("updated ")) out(s); },
  });
  for (const w of r.warnings) out(`warning: ${w}`);
  progress(a, out)(`built ${r.version}: ${r.mods.join(", ")} (${r.files.length} files, ${Math.round(r.bytes / 1024)} KB)`);
  return readBundle(new Uint8Array(readFileSync(join(ROOT, r.zip))), "local");
}

/** tgd's check does not require frames (with the screens off the UI may draw nothing), but a
 *  healthy session that drew none is worth a word: a leftover app may hold the display. */
async function framesNote(dev: Device, out: Out): Promise<void> {
  const r = sessionView(await status(dev).catch(() => null)).report;
  if (r && r.frames === 0)
    out(`warning: the UI drew no frames in its first ${r.t} s (screens off? something else holding the display? ./tg logs --all)`);
}

function describe(s: TgdStatus | null): string {
  if (!s) return "tinkerglass is not installed";
  const lines = [
    `tinkerglass ${s.version ?? "?"} (${s.dir ?? "no current version"}), tgd ${s.tgd}`,
    `session: ${s.session.running ? (isHealthy(s) ? "running, healthy" : "running, not yet healthy") : "not running"}; stock UI ${s.stock_ui || "?"}`,
    `boot start: ${s.armed ? `armed (${s.attempts}/${s.attempts_max} failed starts)${s.boot_trigger === false ? ", but NO TRIGGER planted (./tg boot on)" : ""}` : s.boot_start_installed ? "installed, not armed" : "off"}` +
      `${s.ram && s.armed ? " (from the /vendor install; the RAM try has no boot rc)" : ""}${s.disabled ? "; KILL SWITCH ON" : ""}`,
    `mods: ${(s.mods ?? []).map((m) => `${m.id} ${m.version}`).join(", ") || "none"}${s.ram ? " (RAM try: a restart brings back what is on /vendor)" : ""}`,
    `/vendor: ${s.vendor_ro ? "read-only" : "READ-WRITE"}`,
  ];
  if (s.tree) lines.push(`directories: ${s.tree} (repaired at the next start)`);
  if (s.last_boot) lines.push(`last boot: ${s.last_boot}`);
  if (s.last_crash) lines.push(`last crash: ${s.last_crash}`);
  if (s.other_versions.length) lines.push(`other versions: ${s.other_versions.join(", ")}`);
  return lines.join("\n");
}

const png = (w: number, h: number, rgba: Uint8Array) => Buffer.from(encodePng(w, h, rgba));

register("status", {
  summary: "what is installed and running on the goggles",
  usage: "tg status [--serial=S]",
  run: async (a, out) => {
    const dev = await connectDevice(serial(a));
    const s = await readStatus(dev, await deviceFirmware(dev), progress(a, out));
    out(describe(s), { ok: true, installed: !!s, status: s, suspect: suspect(s) });
    return 0;
  },
});

/** --since: "90s", "5m", "2h", "session" (the running session's UI start) or a date → epoch ms */
async function sinceMs(dev: Device, v: string | undefined, now: number): Promise<number | null> {
  if (!v) return null;
  const m = /^(\d+)(s|m|h)$/.exec(v);
  if (m) return now - Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5 }[m[2] as "s" | "m" | "h"];
  if (v === "session") {
    // a session is one tgd process: the first line of the tgd that logged the last start/boot
    const log = (await tgdLog(dev, 2000)).split("\n");
    const pid = log.findLast((l) => / tgd\[\d+\] (start|boot): /.test(l))?.match(/ tgd\[(\d+)\]/)?.[1];
    const first = pid ? log.find((l) => l.includes(` tgd[${pid}] `)) : undefined;
    const t = first ? Date.parse(first.slice(0, 24)) : NaN;
    if (Number.isNaN(t)) throw new Error("--since=session: no session start in the log");
    return t;
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`--since=${v}: use 90s, 5m, 2h, session or a date`);
  return t;
}

/** One timeline: tinkerglass's log (wall time), the bridge's log (ms since boot) and the kernel
 *  log (s since boot), all in wall time, sorted. */
async function timeline(dev: Device, lines: number): Promise<{ t: number; line: string }[]> {
  const clock = (await dev.sh("date +%s%3N; cat /proc/uptime")).out.trim().split(/\s+/);
  const boot = Number(clock[0]) - parseFloat(clock[1]) * 1000;
  const iso = (t: number) => new Date(t).toISOString();
  const out: { t: number; line: string }[] = [];
  for (const l of (await tgdLog(dev, lines)).split("\n")) {
    const t = Date.parse(l.slice(0, 24));
    if (l && !Number.isNaN(t)) out.push({ t, line: l });
  }
  const bridge = await dev.sh(`tail -n ${lines} ${shq(devPath("run", "pcdisplay/bridge.log"))} 2>/dev/null`);
  for (const l of bridge.out.split("\n")) {
    const m = /^(\d+) (.*)$/.exec(l);
    if (m) { const t = boot + Number(m[1]); out.push({ t, line: `${iso(t)} B bridge ${m[2]}` }); }
  }
  // periodic chatter of the radio, the DSPs, the clock and /blackbox, at every few seconds
  const noise = "WCN BASE: info: (tx|rx):|\\[DSPF\\]: dsp:[0-9] monitor thread|\\(sys_time_record\\)|\\(spc_manager\\) INFO, path";
  const k = await kernelLog(dev, await deviceFirmware(dev), `grep -Ev '${noise}' | tail -n ${lines}`).catch((e: Error) => `[0.0] (tg) kernel log: ${e.message}`);
  for (const l of k.split("\n")) {
    const m = /^\[\s*(\d+\.\d+)\]\s*(.*)$/.exec(l);
    if (m) { const t = boot + parseFloat(m[1]) * 1000; out.push({ t, line: `${iso(t)} K ${m[2]}` }); }
  }
  return out.sort((x, y) => x.t - y.t);
}

register("logs", {
  summary: "the goggles' tinkerglass log (-f: follow; --mod=<id>: one module; --since=90s|5m|session|<date>; --grep=<regex>; --all: one timeline with the bridge (B) and kernel (K) logs, in wall time; --bridge: PC Display bridge log alone; --report=file.json: every log, whole, as the app's report)",
  usage: "tg logs [-f|--follow] [--mod=<id>] [--lines=N] [--since=90s|5m|session|<date>] [--grep=<regex>] [--all] [--bridge] [--report=file.json]",
  run: async (a, out) => {
    const dev = await connectDevice(serial(a));
    if (a.flags.has("report")) {
      const file = flagStr(a, "report") ?? `tinkerglass-report-${Date.now()}.json`;
      const s = await status(dev).catch(() => null);
      const r = await collectReport(dev, { client: "tg", firmware: (await deviceFirmware(dev)).version, status: s });
      writeFileSync(file, JSON.stringify(r, null, 2) + "\n");
      out(`${file}: ${Object.keys(r.logs).join(", ")}; ${r.denials ? `${r.denials.length} SELinux denial(s)` : "SELinux denials unknown (kernel log unreadable)"}`, { ok: true, file });
      return 0;
    }
    const mod = flagStr(a, "mod");
    const lines = Number(flagStr(a, "lines") ?? 300);
    if (a.flags.has("bridge")) {
      const r = await dev.sh(`tail -n ${lines} ${shq(devPath("run", "pcdisplay/bridge.log"))} 2>/dev/null`);
      out(r.out.trimEnd(), { ok: true, log: r.out });
      return 0;
    }
    const grep = flagStr(a, "grep") ? new RegExp(flagStr(a, "grep")!, "i") : null;
    const since = await sinceMs(dev, flagStr(a, "since"), Date.now());
    const keep = (l: string) => !!l && (!mod || l.includes(` ${mod}[`)) && (!grep || grep.test(l)) &&
      (since === null || Date.parse(l.slice(0, 24)) >= since);
    if (a.flags.has("all")) {
      const all = (await timeline(dev, lines)).map((x) => x.line).filter(keep);
      out(all.join("\n"), { ok: true, lines: all });
      return 0;
    }
    const filter = (t: string) => t.split("\n").filter(keep);
    let seen = filter(await tgdLog(dev, lines));
    out(seen.join("\n"), { ok: true, lines: seen });
    if (!a.flags.has("follow") && !a.flags.has("f") && !a.pos.includes("-f")) return 0;
    for (;;) {
      await sleep(2000);
      const now = filter(await tgdLog(dev, 200));
      const last = seen[seen.length - 1];
      const i = last ? now.lastIndexOf(last) : -1;
      const fresh = i >= 0 ? now.slice(i + 1) : now;
      for (const l of fresh) out(l, { line: l });
      if (fresh.length) seen = now;
    }
  },
});

async function installCmd(a: Args, out: Out, target: "vendor" | "ram"): Promise<number> {
  const pr = flagStr(a, "pr");
  if (pr !== undefined) return withPrBundle(a, out, pr, () => installCmd(a, out, target));
  const dev = await connectDevice(serial(a));
  const bundle = await loadBundle(a, out);
  const fw = await deviceFirmware(dev);
  if (fw.status !== "supported") out(`warning: firmware ${fw.version ?? "unknown"} is ${fw.status}; only ${fw.latest} is supported`);
  await ensurePermissive(dev, fw, progress(a, out));
  const cur = await status(dev);
  const listed = flagStr(a, "mods")?.split(",").filter(Boolean);
  const pushed = a.pos.filter((p) => !p.startsWith("-"));
  const installed = (cur?.mods ?? []).filter((m) => m.kind !== "core").map((m) => m.id);
  const mods = listed ?? (pushed.length ? [...new Set([...installed, ...pushed])] : installed.length ? installed : defaultSelection(bundle));
  if (a.flags.has("boot-start") && !fw.bootStart)
    throw new Error(`boot start is not possible on firmware ${fw.version ?? "unknown"}: ${fw.bootStartNote ?? "untested"}`);
  // reinstalling keeps a boot start the user armed; it is never turned on implicitly
  const keep = !!cur?.armed && target === "vendor" && !a.flags.has("no-boot-start");
  if (a.flags.has("no-boot-start") && cur?.armed) out("boot start will be off after this install");
  const res = await install(dev, bundle, { mods, bootStart: a.flags.has("boot-start") || keep }, {
    firmware: fw, target, log: progress(a, out), client: `tg ${bundle.meta.version}${pr ? ` PR #${pr}` : ""}`,
    permissive: permissive(a), replaceNatartos: a.flags.has("replace-natartos"),
  });
  out(res.ok
    ? `${res.plan.dir} ${target === "ram" ? "running from RAM (a reboot restores the previous state)" : "installed"} and healthy`
    : `failed: ${res.error}${res.rolledBack ? " (rolled back)" : ""}`,
  { ok: res.ok, dir: res.plan.dir, mods: res.plan.mods.map((m) => m.manifest.id), rolledBack: res.rolledBack, error: res.error, suspect: res.suspect, warnings: res.plan.warnings });
  if (res.ok && !a.json) await framesNote(dev, out);
  return res.ok ? 0 : 1;
}

register("install", {
  summary: "install on /vendor (persistent); --bundle=zip or the working tree",
  usage: "tg install [--bundle=zip|--pr=<n>] [--mods=a,b] [--boot-start|--no-boot-start] [--permissive] [--replace-natartos]   (--replace-natartos: the one-time migration, removes natartos and its leftovers)",
  run: (a, out) => installCmd(a, out, "vendor"),
});

register("push", {
  summary: "build the working tree (or a pull request's CI bundle: --pr=<n>, needs gh) and install it to RAM (gone after a reboot) — the dev loop; --undo: end the RAM try now, as a restart would",
  usage: "tg push [mod...] [--bundle=zip|--pr=<n> [--repo=owner/name]] [--experimental] [--permissive] | tg push --undo",
  run: async (a, out) => {
    if (!a.flags.has("undo")) return installCmd(a, out, "ram");
    const dev = await connectDevice(serial(a));
    const r = await privileged(dev, "leave-ram", { firmware: await deviceFirmware(dev), log: progress(a, out), permissive: permissive(a) });
    out(r.ram ? "RAM try ended: the stock UI is back; the version on /vendor (if any) is current again (./tg start runs it)"
      : "no RAM try was running", r);
    return 0;
  },
});

register("uninstall", {
  summary: "remove tinkerglass from the goggles (--purge: also settings and data)",
  usage: "tg uninstall [--purge] [--permissive]",
  run: async (a, out) => {
    const dev = await connectDevice(serial(a));
    await uninstall(dev, a.flags.has("purge"), await deviceFirmware(dev), progress(a, out), permissive(a));
    out("removed", { ok: true });
    return 0;
  },
});

/** What boot start does by itself, for safety (the web app shows the same note, host/core). */
const ARMED_NOTE = `armed. ${bootStartText("with ./tg boot on")}\n./tg status shows the last boot.`;

register("stop", {
  summary: "stop the mods; the stock UI comes back",
  usage: "tg stop",
  run: async (a, out) => {
    const r = await tgd(await connectDevice(serial(a)), "stop");
    out(r.ok ? "done" : `failed: ${r.error}`, r);
    return r.ok ? 0 : 1;
  },
});

register("rollback", {
  summary: "swap back to the previous version (if one is kept); tg start runs it",
  usage: "tg rollback [--permissive]",
  run: async (a, out) => {
    const dev = await connectDevice(serial(a));
    const r = await privileged(dev, "rollback", { firmware: await deviceFirmware(dev), log: progress(a, out), permissive: permissive(a) });
    out("done", r);
    return 0;
  },
});

register("boot", {
  summary: "boot start: on = start the mods at every normal power-on (also re-arms after it paused itself), off = never",
  usage: "tg boot on|off",
  run: async (a, out) => {
    const on = a.pos[0] === "on";
    if (!["on", "off"].includes(a.pos[0] ?? "")) throw new Error("usage: tg boot on|off");
    const dev = await connectDevice(serial(a));
    const s = await status(dev).catch(() => null);
    // a RAM try hides the installed boot rc: arming waits for the real install to be current again
    if (on && s?.ram) throw new Error("a RAM try is running: ./tg push --undo (or restart the goggles) first, then ./tg boot on");
    const r = await setBootStart(dev, on, { firmware: await deviceFirmware(dev), log: progress(a, out), permissive: permissive(a) });
    out(on ? ARMED_NOTE : `boot start off (the trigger is removed)${s?.ram ? "; to turn it on again: ./tg push --undo (or a restart), then ./tg boot on" : ""}`, r);
    return 0;
  },
});

register("safe", {
  summary: "kill switch: on = no mod sessions at all (also at boot)",
  usage: "tg safe on|off",
  run: async (a, out) => {
    const on = a.pos[0] === "on";
    if (!["on", "off"].includes(a.pos[0] ?? "")) throw new Error("usage: tg safe on|off");
    const dev = await connectDevice(serial(a));
    const r = await setSafeMode(dev, on, { firmware: await deviceFirmware(dev), log: progress(a, out), permissive: permissive(a) });
    out(`kill switch ${on ? "on" : "off"}`, r);
    return 0;
  },
});

register("start", {
  summary: "start the mods exactly as at boot (stock UI's SELinux domain, enforcing), wait until healthy, list SELinux denials; a running session reloads its UI instead (no stock UI in between, no settle wait); --full: stop it and start anew",
  usage: "tg start [--full] [--permissive]",
  run: async (a, out) => {
    const dev = await connectDevice(serial(a));
    const o = { firmware: await deviceFirmware(dev), log: progress(a, out), permissive: permissive(a) };
    const r = a.flags.has("full") ? await startSession(dev, o) : await reloadSession(dev, o);
    out(r.ok ? "running and healthy"
      : r.status?.session.running ? "not healthy after 90 s; see ./tg logs" : `stopped: ${r.status?.last_crash ?? "see ./tg logs"}`,
    { ok: r.ok, status: r.status, denials: r.denials });
    if (r.ok && !a.json) await framesNote(dev, out);
    return r.ok ? 0 : 1;
  },
});

register("config", {
  summary: "show or change a mod's settings (restarts the mods as tg start does, unless all changed settings are live)",
  usage: "tg config <mod> [key=value ...] [--permissive]",
  run: async (a, out) => {
    const [mod, ...sets] = a.pos;
    if (!mod) throw new Error("usage: tg config <mod> [key=value ...]");
    const dev = await connectDevice(serial(a));
    const bundle = await readBundle(new Uint8Array(readFileSync(join(ROOT, `out/tinkerglass-${JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version}.zip`))), "local").catch(() => null);
    const m = bundle?.meta.mods.find((x) => x.manifest.id === mod)?.manifest;
    if (!m) throw new Error(`no manifest for ${mod} in out/ (run ./tg build)`);
    const cur = (await dev.sh(`cat ${shq(devPath("config", `${mod}.conf`))} 2>/dev/null`)).out;
    const values: Record<string, unknown> = parseConfig(m, cur);
    for (const s of sets) {
      const i = s.indexOf("=");
      if (i < 1 || !m.config?.[s.slice(0, i)]) throw new Error(`unknown setting ${s.slice(0, i)} (has: ${Object.keys(m.config ?? {}).join(", ")})`);
      const k = s.slice(0, i), v = s.slice(i + 1);
      values[k] = m.config[k].type === "bool" ? v === "1" || v === "true" : v;
    }
    const keys = sets.map((s) => s.slice(0, s.indexOf("=")));
    if (sets.length)
      await writeConfig(dev, mod, configText(m, values),
        needsReload(m, keys) ? { firmware: await deviceFirmware(dev), log: progress(a, out), permissive: permissive(a) } : null);
    out(Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n"), { ok: true, config: values });
    return 0;
  },
});

register("shell", {
  summary: "run a command in the goggles' root shell, stdout and stderr together (no args: interactive adb shell); --permissive: in a short permissive window (kill or read what the shell may not under enforcing), the previous mode is restored",
  usage: "tg shell [--permissive] [command...]",
  run: async (a, out) => {
    if (!a.pos.length) return spawnSync("adb", [...(serial(a) ? ["-s", serial(a)!] : []), "shell"], { stdio: "inherit" }).status ?? 1;
    const dev = await connectDevice(serial(a));
    const fw = a.flags.has("permissive") ? await deviceFirmware(dev) : null;
    const switched = fw ? await ensurePermissive(dev, fw) : false;
    let r;
    try { r = await dev.sh(`{ ${a.pos.join(" ")}\n} 2>&1`); } finally { if (switched) await ensureEnforcing(dev, fw!); }
    out(r.out.trimEnd() + (r.code ? `${r.out.trim() ? "\n" : ""}(exit ${r.code})` : ""), { ok: r.code === 0, code: r.code, out: r.out });
    return r.code === 0 ? 0 : 1;
  },
});

register("open", {
  summary: "start a mod's app as a tap in the goggles' menu does (e.g. tg open pcdisplay); --args=\"-V -H\": extra arguments; --snap=file.png screenshots afterwards",
  usage: "tg open <entry|mod> [--args=\"...\"] [--snap=file.png] [--scale=1|2|4]",
  run: async (a, out) => {
    const name = a.pos[0];
    if (!name) throw new Error("usage: tg open <entry|mod> (see the menu file: tg shell cat /vendor/tinkerglass/current/menu)");
    const dev = await connectDevice(serial(a));
    await launchApp(dev, name, (flagStr(a, "args") ?? "").split(/\s+/).filter(Boolean));
    const snap = flagStr(a, "snap");
    if (snap) {
      await sleep(Number(flagStr(a, "settle") ?? 1500));
      const shot = await screenshot(dev, { scale: Number(flagStr(a, "scale") ?? 2) });
      writeFileSync(snap, png(shot.w, shot.h, shot.rgba));
    }
    out(`started ${name}${snap ? `; ${snap}` : ""}`, { ok: true, app: name, snap });
    return 0;
  },
});

register("snap", {
  summary: "screenshot of the goggles' UI as PNG (needs a running session); --scale=2|4 for a smaller, faster one",
  usage: "tg snap [file.png] [--scale=1|2|4] [--alpha]",
  run: async (a, out) => {
    const dev = await connectDevice(serial(a));
    const shot = await screenshot(dev, { scale: Number(flagStr(a, "scale") ?? 1), opaque: !a.flags.has("alpha") });
    const file = a.pos[0] ?? `snap-${Date.now()}.png`;
    writeFileSync(file, png(shot.w, shot.h, shot.rgba));
    out(file, { ok: true, file, w: shot.w, h: shot.h });
    return 0;
  },
});

register("key", {
  summary: `press goggle buttons (${KEYS.join(", ")}), e.g. tg key DOWN DOWN OK; --snap=file.png screenshots afterwards`,
  usage: "tg key <KEY>... [--hold=ms] [--gap=ms] [--snap=file.png] [--scale=1|2|4]",
  run: async (a, out) => {
    const keys = a.pos.map((k) => k.toUpperCase());
    const bad = keys.filter((k) => !isKey(k));
    if (!keys.length || bad.length) throw new Error(`usage: tg key <KEY>... (keys: ${KEYS.join(", ")})${bad.length ? `; unknown: ${bad.join(", ")}` : ""}`);
    const dev = await connectDevice(serial(a));
    await pressKeys(dev, keys as KeyName[], { holdMs: Number(flagStr(a, "hold") ?? device.key_hold_ms), gapMs: Number(flagStr(a, "gap") ?? 250) });
    const snap = flagStr(a, "snap");
    if (!snap) { out(`pressed ${keys.join(" ")}`, { ok: true, keys }); return 0; }
    await sleep(Number(flagStr(a, "settle") ?? 400));
    const shot = await screenshot(dev, { scale: Number(flagStr(a, "scale") ?? 2) });
    writeFileSync(snap, png(shot.w, shot.h, shot.rgba));
    out(`pressed ${keys.join(" ")}; ${snap}`, { ok: true, keys, file: snap, w: shot.w, h: shot.h });
    return 0;
  },
});

register("doctor", {
  summary: "read-only check of this machine's tools (what is missing, how to get it) and of the goggles",
  usage: "tg doctor [--replace-natartos]",
  run: async (a, out) => {
    const checks: { name: string; ok: boolean; detail: string }[] = [];
    const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
    const has = (c: string, arg = "--version") => spawnSync(c, [arg], { encoding: "utf8" }).status === 0;
    add("node >= 24", Number(process.versions.node.split(".")[0]) >= 24, `${process.versions.node}${Number(process.versions.node.split(".")[0]) >= 24 ? "" : " — https://nodejs.org"}`);
    add("dependencies", existsSync(join(ROOT, "node_modules/fflate")), existsSync(join(ROOT, "node_modules/fflate")) ? "installed" : "pnpm install");
    add("adb", adbAvailable(), adbAvailable() ? "found" : "Android platform-tools: https://developer.android.com/tools/releases/platform-tools");
    add("ndk", !!findNdk(), findNdk() ?? "not found (only for device code): sdkmanager 'ndk;27.1.12297006', or set ANDROID_NDK_HOME");
    add("gh", has("gh"), has("gh") ? "found" : "only for --pr and ./tg web without an NDK: https://cli.github.com");
    add("cc", has("cc"), has("cc") ? "found" : "only for pnpm test: a C compiler (gcc or clang); Linux or macOS");
    if (adbAvailable() && (await adbDevices()).some((d) => d.state === "device")) {
      const dev = await connectDevice(serial(a));
      const fw = await deviceFirmware(dev);
      add("firmware", fw.status === "supported", `${fw.version ?? "unknown"} (${fw.status}; latest ${fw.latest})`);
      const mode = await selinuxMode(dev);
      add("selinux", true, mode === "Enforcing" ? "Enforcing, as after a boot" : `${mode} (until the next host start, install or reboot; --permissive keeps it)`);
      const ro = (await dev.sh("grep ' /vendor ' /proc/mounts")).out;
      add("/vendor read-only", /\sro[,\s]/.test(ro), ro.trim().split(" ").slice(3, 4).join("") || "?");
      const df = (await dev.sh("df /vendor /data 2>/dev/null | tail -n 2")).out.trim().replace(/\s+/g, " ");
      add("free space", true, df);
      if (a.flags.has("replace-natartos")) {
        const legacy = await detectLegacy(dev);
        add("no old natartos", !legacy.present && !legacy.leftovers, legacy.present || legacy.leftovers
          ? `natartos ${legacy.version ?? ""} ${legacy.present ? "files" : "leftovers in /data"} present${legacy.running ? ", running" : ""} (tg install --replace-natartos removes them)` : "none");
      }
      const s = await status(dev).catch((e: Error) => { add("tinkerglass", false, e.message); return undefined; });
      if (s !== undefined) {
        add("tinkerglass", true, s ? `${s.version}${s.ram ? " (RAM try)" : ""} ${isHealthy(s) ? "healthy" : s.session.running ? "starting" : "not running"}` : "not installed");
        if (s) add("directories", !s.tree, s.tree ?? "all present, modes and labels as in the contract");
      }
      // pidof can't see other domains' processes under enforcing; init's view works in both modes
      const ui = (await dev.sh("getprop init.svc.dji_glasses")).out.trim();
      add("stock UI service", ui === "running" || !!s?.session.running, `init.svc.dji_glasses=${ui || "?"}${s?.session.running ? " (session running)" : ""}`);
    } else add("goggles", false, "no ADB device (./tg connect)");
    out(checks.map((c) => `${c.ok ? "ok  " : "WARN"} ${c.name.padEnd(18)} ${c.detail}`).join("\n"), { ok: checks.every((c) => c.ok), checks });
    return 0;
  },
});

register("connect", {
  summary: "enable root ADB over USB (DUML); --scan: also try unknown cmd_ids (risky)",
  usage: "tg connect [--scan] [--yes]",
  run: async (a, out) => {
    let usbMod: { WebUSB: new (o: { allowAllDevices: boolean }) => USB };
    try {
      usbMod = (await import("usb")) as unknown as typeof usbMod;
    } catch {
      throw new Error("the 'usb' package is not installed (pnpm install; it needs libusb on Linux)");
    }
    const { enableAdb } = await import("../../core/src/usb.ts");
    const usb = new usbMod.WebUSB({ allowAllDevices: true });
    const devs = await usb.getDevices();
    const d = devs.find((x) => x.vendorId === device.usb.vid);
    if (!d) throw new Error("no DJI device on USB (check the cable; on Linux check the udev rule in docs/dev.md)");
    const r = await enableAdb(usb, {
      log: progress(a, out),
      pick: async () => d,
      allowScan: a.flags.has("scan"),
      confirmFirmware: async (fw) => {
        if (fw.status === "supported") return true;
        out(`firmware ${fw.version ?? "unknown"} is not supported (latest supported: ${fw.latest})`);
        return a.flags.has("yes");
      },
    });
    // wait until the goggles are back in ADB mode
    let up = false;
    for (let i = 0; i < 20 && !up; i++) {
      try { await connectDevice(serial(a)); up = true; } catch { await sleep(1000); }
    }
    if (!up) throw new Error("ADB did not come up (adb devices)");
    out(r.alreadyEnabled ? "ADB already enabled" : `ADB enabled; firmware ${r.firmware.version}`, { ok: true, ...r });
    return 0;
  },
});

/** Install a pull request's CI bundle (push/install --pr=<n>; needs gh). */
async function withPrBundle(a: Args, out: Out, pr: string, run: () => Promise<number>): Promise<number> {
  if (!/^\d+$/.test(pr)) throw new Error("--pr needs a pull request number");
  const repo = flagStr(a, "repo") ? ["-R", flagStr(a, "repo")!] : [];
  const sha = execFileSync("gh", ["pr", "view", pr, ...repo, "--json", "headRefOid", "-q", ".headRefOid"]).toString().trim();
  out(`PR #${pr} (${sha.slice(0, 8)}): downloading its CI bundle…`);
  const zip = ciBundle(sha, repo);
  try {
    a.flags.delete("pr");
    a.flags.set("bundle", zip);
    return await run();
  } finally {
    rmSync(dirname(zip), { recursive: true, force: true });
  }
}
