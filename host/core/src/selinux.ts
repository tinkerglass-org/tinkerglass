// SELinux for host connections: goggles that booted stock are made permissive by the host's own
// server (core.link --socket) before it serves, through the kernel's enforce byte (docs/safety.md,
// I8); it refuses to serve when that does not take. For the Goggles N3 the host loads a patched
// policy before that (permissive.ts); on their older firmware the server serves under enforcing.
// Here: the firmware a connection records, the refusal hosts show (once, without retrying: a
// retry cannot change it), and the switch from the root shell for a platform whose enforce byte
// /dev/mem does not reach (the SDR Transmission 2, `tg dev permissive`).
import { device, detectPlatform, firmwareFromBuild, firmwareFromIncremental, firmwareInfo, firmwareListText, platformName, targetPlatform, type FirmwareInfo, type SelinuxSwitch } from "./contract.ts";
import { shq, sleep, type Device } from "./device.ts";

/** Why goggles that stayed enforcing are refused: everything of ours needs permissive (the
 *  server may not run tgd in the session's domain, remount /vendor, write /cache or reach our tree). */
export function stayedEnforcing(fw: FirmwareInfo | undefined): string {
  if (fw?.selinuxSwitch) {
    return `SELinux is enforcing on ${platformName(fw.platform)} (${fw.version ?? "unknown"}): run \`tg dev permissive on\` first (persists until reboot).`;
  }
  const platform = fw && fw.platform !== targetPlatform() ? `${platformName(fw.platform)} ` : "";
  const tested = fw?.supported.length ? firmwareListText(fw.supported) : fw?.latest ?? "?";
  const advice = fw?.status === "supported"
    ? "Restart the goggles and connect again."
    : `It is tested on firmware ${tested}: update the goggles to it with DJI Fly, or wait for a tinkerglass that knows this firmware.`;
  return `SELinux stays enforcing: ${platform}firmware ${fw?.version ?? "unknown"} has no known selinux_state address, ` +
    "so tinkerglass cannot switch it to permissive and does not work with these goggles. " + advice;
}

/** The host's server refused to serve: SELinux stayed enforcing (it said `enforcing`, exit 3). */
export class StaysEnforcing extends Error {
  constructor(fw: FirmwareInfo | undefined) {
    super(stayedEnforcing(fw));
    this.name = "StaysEnforcing";
  }
}

/** The goggles' platform from their Android product properties. The hint, from the last DUML handshake,
 *  counts only when they say nothing: with two goggles it can be about the other ones. */
export async function detectDevicePlatform(dev: Device, hint?: string | null): Promise<string> {
  const fromDevice = detectPlatform((await dev.sh("getprop ro.product.device")).out);
  if (fromDevice) return fromDevice;
  const fromName = detectPlatform((await dev.sh("getprop ro.product.name")).out);
  return fromName ?? detectPlatform(hint) ?? targetPlatform();
}

/** Once per ADB connection: records the firmware. `firmware` is set only once it finished, so a
 *  transport can mark a connection that is not set up yet (no `firmware`). */
export async function connected(dev: Device, platformHint?: string | null): Promise<void> {
  const platform = await detectDevicePlatform(dev, platformHint);
  const version = firmwareFromBuild((await dev.sh("getprop ro.dji.build.version")).out.trim(), platform)
    ?? firmwareFromIncremental((await dev.sh("getprop ro.build.version.incremental")).out.trim(), platform);
  dev.firmware = firmwareInfo(version, platform);
}

/** These goggles install and run the mods under enforcing (the Goggles N3 on 01.00.0900, contract/firmware.json
 *  install: vendor_flat). */
export const installsEnforcing = (fw: FirmwareInfo | null | undefined): boolean =>
  !!fw?.flat;

// ---- the switch from the root shell (contract/firmware.json selinux_switch) -----------------------
//
// On the SDR Transmission 2 /dev/mem serves only non-reserved RAM, so the enforce byte cannot be
// written, and the root ADB shell (su:s0) may neither write the enforce node nor execute anything
// it wrote. What it may do: create files and a FIFO in the blackbox daemon's data_flow_folder,
// restart that daemon, and crash a child. The daemon (sel_services) removes what is not a flight
// directory with system("rm -rf <dir>/<name>") when its own remover rejects the file type, so a
// FIFO whose name is a shell line runs as sel_services, which may write core_pattern. A
// core_pattern that starts with `|` makes the kernel run that line as u:r:kernel:s0 at the next
// crash, and kernel is the one domain that may write the enforce node. While enforcing only the
// payload can put core_pattern back; once permissive the shell can. Both knobs are kernel state:
// a reboot enforces again with the stock core_pattern.

export type SelinuxMode = "permissive" | "enforcing" | "unknown";

/** What the root shell sees of SELinux. Under enforcing su may read neither the mode nor
 *  core_pattern: the denials are what "enforcing" looks like. */
export interface SelinuxState {
  mode: SelinuxMode;
  uid: string;                  /* "" when unknown */
  context: string;
  getenforce: string;           /* what getenforce said */
  enforce: string;              /* what the enforce node read */
  service: string;              /* init.svc.<service> of the switch, "" without one */
  corePattern: string | null;   /* null: not readable */
}

/** What su plants in stage_dir, and the directory it plants under flow_dir. Names of our own: what
 *  another tool left there is neither used nor removed. */
export const SWITCH_FILES = {
  dir: "tg_sel", zero: "tg_sel_zero", log: "tg_sel.log", stock: "tg_sel_stock", k0: "tg_sel_k0",
  on: "tg_sel_on.sh", test: "tg_sel_test.sh", back: "tg_sel_back.sh",
} as const;

const ENFORCE = device.paths.selinux_enforce, PATTERN = device.paths.core_pattern;
/** What is left when core_pattern could not be put back (appended to the error). */
const LEFT = "; core_pattern stays armed until a reboot (a crash then only runs our helper, which writes 0 to the enforce node or fails): restart the device";

/** key=value lines of a script's output (the first line of each key). */
function keyValues(out: string): Record<string, string> {
  const kv: Record<string, string> = {};
  for (const line of out.split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i > 0 && kv[line.slice(0, i)] === undefined) kv[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return kv;
}

export async function selinuxState(dev: Device, fw: FirmwareInfo): Promise<SelinuxState> {
  const svc = fw.selinuxSwitch?.service;
  const r = await dev.sh([
    'echo "uid=$(id -u 2>&1)"',
    'echo "ctx=$(cat /proc/self/attr/current 2>&1)"',
    'echo "ge=$(getenforce 2>&1)"',
    `echo "enf=$(cat ${shq(ENFORCE)} 2>&1)"`,
    `echo "cp=$(cat ${shq(PATTERN)} 2>&1)"`,
    ...(svc ? [`echo "svc=$(getprop init.svc.${svc})"`] : []),
  ].join("\n"));
  const k = keyValues(r.out);
  const ge = k.ge ?? "", enf = k.enf ?? "", cp = k.cp ?? "";
  const mode: SelinuxMode = /permissive/i.test(ge) || enf === "0" ? "permissive"
    : /denied|enforcing/i.test(ge) ? "enforcing" : "unknown";
  return {
    mode, uid: k.uid ?? "", context: k.ctx ?? "", getenforce: ge, enforce: enf,
    service: svc ? k.svc ?? "" : "",
    corePattern: mode === "permissive" && !/denied/i.test(cp) ? cp : null,
  };
}

/** The FIFO's name: a shell line. A file name cannot hold `/`, so the sourced script's path is
 *  built inside the daemon's shell from its cwd (`$(pwd)` is `/` for a service init starts; mksh's
 *  ${S:0:1} takes the first character). */
export const fifoName = (sw: SelinuxSwitch, script: string) =>
  "x;S=$(pwd);S=${S:0:1};. " + sw.stage_dir.split("/").filter(Boolean).map((p) => "${S}" + p).join("") + "${S}" + script;

/** The line the kernel runs at the next crash: core_pattern's pipe form, split on whitespace
 *  without a shell, so no quotes; toybox dd or cp, never setenforce (it links libselinux, which
 *  reads /proc, and the kernel domain may not). */
const helperLine = (sw: SelinuxSwitch, what: string) => `|${sw.helper} ${what}`;
const ON_LINE = (sw: SelinuxSwitch) => helperLine(sw, `dd if=${sw.stage_dir}/${SWITCH_FILES.zero} of=${ENFORCE}`);
const TEST_LINE = (sw: SelinuxSwitch) => helperLine(sw, `cp ${ENFORCE} ${sw.stage_dir}/${SWITCH_FILES.k0}`);

/** The payloads the daemon's scan sources as sel_services (mksh). Sourced, so `exit 0` ends the
 *  scan's shell with success; run twice per restart on the unit, so each takes the snapshot only
 *  when absent and says in one marked line what it did. */
function payloads(sw: SelinuxSwitch): Record<"on" | "test" | "back", string[]> {
  const F = SWITCH_FILES, D = sw.stage_dir, L = `$D/${F.log}`, S = `$D/${F.stock}`;
  const head = (what: string) => [
    `D=${shq(D)}`,
    `{ echo "== ${what}: uid=$(/system/bin/id -u 2>&1) ctx=$(/system/bin/cat /proc/self/attr/current 2>&1)"; } >> ${L} 2>&1`,
  ];
  const arm = (what: string, line: string) => [
    ...head(what),
    `if [ ! -s ${S} ]; then /system/bin/cat ${PATTERN} > ${S} 2>>${L}; fi`,
    `if [ -s ${S} ]; then`,
    `  echo "${line}" > ${PATTERN} 2>>${L}`,
    `  echo "armed: $(/system/bin/cat ${PATTERN} 2>&1)" >> ${L}`,
    `else`,
    `  echo "ABORT: no core_pattern snapshot" >> ${L}`,
    `fi`,
    `exit 0`,
  ];
  return {
    on: arm("on", ON_LINE(sw)),
    test: arm("test", TEST_LINE(sw)),
    back: [
      ...head("back"),
      `if [ -s ${S} ]; then`,
      `  /system/bin/cat ${S} > ${PATTERN} 2>>${L}`,
      `  echo "back: $(/system/bin/cat ${PATTERN} 2>&1)" >> ${L}`,
      `else`,
      `  echo "ABORT: no core_pattern snapshot" >> ${L}`,
      `fi`,
      `exit 0`,
    ],
  };
}

function requireSwitch(fw: FirmwareInfo): SelinuxSwitch {
  if (fw.selinuxSwitch) return fw.selinuxSwitch;
  throw new Error(`${platformName(fw.platform)}: no switch from the root shell is known` +
    (fw.selinuxState.length ? "; these goggles turn permissive by their enforce byte whenever a host connects" : ""));
}

async function rootState(dev: Device, fw: FirmwareInfo): Promise<SelinuxState> {
  const st = await selinuxState(dev, fw);
  if (st.uid !== "0")
    throw new Error(`the ADB shell is not root (uid ${st.uid || "unknown"})${fw.adbManual ? `: ${fw.adbManual}, then connect again` : ""}`);
  return st;
}

/** su writes the payloads and the helper's input to stage_dir, and clears what an earlier run left. */
async function plant(dev: Device, sw: SelinuxSwitch): Promise<void> {
  const F = SWITCH_FILES, p = payloads(sw);
  const file = (name: string, lines: string[]) => `printf '%s\\n' ${lines.map(shq).join(" ")} > $D/${name}`;
  const r = await dev.sh([
    `D=${shq(sw.stage_dir)}`,
    `B=${shq(sw.flow_dir)}`,
    `rm -rf $B/${F.dir} $B/${F.dir}.tar.gz`,
    `rm -f $D/${F.log} $D/${F.stock} $D/${F.k0}`,
    `printf 0 > $D/${F.zero}`,
    file(F.on, p.on),
    file(F.test, p.test),
    file(F.back, p.back),
    `chmod 644 $D/${F.zero} $D/${F.on} $D/${F.test} $D/${F.back}`,
    `ls $D`,
  ].join("\n"));
  const missing = [F.zero, F.on, F.test, F.back].filter((n) => !r.out.split(/\s+/).includes(n));
  if (missing.length)
    throw new Error(`cannot write to ${sw.stage_dir} (${missing.join(", ")} missing)${r.out.trim() ? `: ${r.out.trim().slice(-300)}` : `: exit ${r.code}`}`);
}

/** The FIFO under flow_dir: its name runs `script` from stage_dir when the daemon scans. */
async function plantFifo(dev: Device, sw: SelinuxSwitch, script: string): Promise<void> {
  const r = await dev.sh([
    `B=${shq(sw.flow_dir)}`,
    `rm -rf $B/${SWITCH_FILES.dir} $B/${SWITCH_FILES.dir}.tar.gz`,
    `( mkdir $B/${SWITCH_FILES.dir} && cd $B/${SWITCH_FILES.dir} && mkfifo ${shq(fifoName(sw, script))} ); echo "mkfifo_rc=$?"`,
  ].join("\n"));
  if (!/^mkfifo_rc=0$/m.test(r.out))
    throw new Error(`cannot create the FIFO under ${sw.flow_dir} (mkfifo ${(r.out.match(/mkfifo_rc=(\d+)/) ?? [])[1] ?? `exit ${r.code}`})` +
      (r.out.trim() ? `: ${r.out.trim().slice(-300)}` : ""));
}

const removeFifo = (dev: Device, sw: SelinuxSwitch) =>
  dev.sh(`rm -rf ${shq(`${sw.flow_dir}/${SWITCH_FILES.dir}`)} ${shq(`${sw.flow_dir}/${SWITCH_FILES.dir}.tar.gz`)}`);

/** Restarts the daemon and waits for its scan to run the payload: the value of its marked log line. */
async function runPayload(dev: Device, sw: SelinuxSwitch, marker: string, log: (s: string) => void): Promise<string> {
  const r = await dev.sh(`setprop ctl.restart ${sw.service}`);
  if (r.code !== 0) throw new Error(`cannot restart ${sw.service} (exit ${r.code})`);
  const end = Date.now() + sw.payload_wait_ms;
  for (;;) {
    const text = (await dev.sh(`cat ${shq(`${sw.stage_dir}/${SWITCH_FILES.log}`)} 2>/dev/null`)).out;
    const line = text.split(/\r?\n/).find((l) => l.startsWith(marker));
    if (line) return line.slice(marker.length).trim();
    if (Date.now() >= end)
      throw new Error(`${sw.service} did not run the payload within ${Math.round(sw.payload_wait_ms / 1000)} s` +
        (text.trim() ? ` (its log: ${text.trim().slice(-200)})` : ""));
    log(`waiting for ${sw.service} to run the payload…`);
    await sleep(500);
  }
}

/** A child that dies by SIGSEGV: the kernel's core pipe runs the armed helper. */
const crash = (dev: Device) => dev.sh(`${device.paths.shell} -c 'kill -11 $$'`);

async function waitMode(dev: Device, fw: FirmwareInfo, want: SelinuxMode, ms: number): Promise<SelinuxState> {
  const end = Date.now() + ms;
  for (;;) {
    const st = await selinuxState(dev, fw);
    if (st.mode === want || Date.now() >= end) return st;
    await sleep(250);
  }
}

/** core_pattern back to the snapshot, whichever way this domain can: permissive, the shell writes
 *  it itself; enforcing, only the payload can. False when neither read the snapshot back. */
async function putPatternBack(dev: Device, fw: FirmwareInfo, sw: SelinuxSwitch, log: (s: string) => void): Promise<boolean> {
  const stock = (await dev.sh(`cat ${shq(`${sw.stage_dir}/${SWITCH_FILES.stock}`)} 2>/dev/null`)).out.trim();
  if (!stock) {
    // nothing armed by us; a helper left by a run that lost its snapshot is gone at the next reboot
    if ((await selinuxState(dev, fw)).corePattern?.startsWith("|")) log("warning: core_pattern holds a pipe helper and no snapshot is left; a reboot restores it");
    return true;
  }
  if ((await selinuxState(dev, fw)).mode === "permissive") {
    const r = await dev.sh(`{ cat ${shq(`${sw.stage_dir}/${SWITCH_FILES.stock}`)} > ${shq(PATTERN)}; } 2>&1; echo "now=$(cat ${shq(PATTERN)} 2>&1)"`);
    const now = keyValues(r.out).now;
    if (now === stock) { log("core_pattern put back from the shell"); return true; }
    log(`the shell could not put core_pattern back (${now || r.out.trim().slice(-200) || "nothing"}): trying the payload`);
  }
  await plantFifo(dev, sw, SWITCH_FILES.back);
  const back = await runPayload(dev, sw, "back: ", log);
  if (back === stock) { log("core_pattern put back through the payload"); return true; }
  log(`core_pattern reads ${back || "nothing"} after the restore (stock: ${stock})`);
  return false;
}

const cleanup = async (dev: Device, sw: SelinuxSwitch, log: (s: string) => void): Promise<void> => {
  const r = await dev.sh(`rm -rf ${shq(`${sw.flow_dir}/${SWITCH_FILES.dir}`)} ${shq(`${sw.flow_dir}/${SWITCH_FILES.dir}.tar.gz`)}; ` +
    `rm -f ${Object.values(SWITCH_FILES).filter((n) => n !== SWITCH_FILES.dir).map((n) => shq(`${sw.stage_dir}/${n}`)).join(" ")}`);
  if (r.code !== 0) log(`warning: could not remove everything planted (${r.out.trim().slice(-200) || `exit ${r.code}`})`);
};

/** Switch to permissive (contract selinux_switch; the SDR Transmission 2) from the root shell:
 *  plant, restart the daemon, crash a child, put core_pattern back, remove what was planted. RAM
 *  only: a reboot enforces again. Throws with what is left when it did not take. */
export async function selinuxPermissive(dev: Device, fw: FirmwareInfo, log: (s: string) => void = () => {}): Promise<SelinuxState> {
  const sw = requireSwitch(fw);
  let st = await rootState(dev, fw);
  if (st.mode === "permissive") return st;
  if (st.service && st.service !== "running") log(`warning: ${sw.service} is ${st.service}; the restart starts it`);
  await plant(dev, sw);
  const giveUp = async (why: string): Promise<never> => {
    await removeFifo(dev, sw).catch(() => {});   // a late scan must not arm core_pattern after we left
    const back = await putPatternBack(dev, fw, sw, log).catch((e: unknown) => { log(`restore failed: ${(e as Error).message}`); return false; });
    await cleanup(dev, sw, log);
    throw new Error(why + (back ? "" : LEFT));
  };
  try {
    await plantFifo(dev, sw, SWITCH_FILES.on);
    log(`restarting ${sw.service}: its start-up scan runs the payload as sel_services`);
    const armed = await runPayload(dev, sw, "armed: ", log);
    if (armed !== ON_LINE(sw)) return await giveUp(`the payload could not arm core_pattern (${armed || "it did not run"})`);
    log("core_pattern armed; crashing a child shell: the kernel runs the helper");
    await crash(dev);
    st = await waitMode(dev, fw, "permissive", 6000);   // as long as core.link gives the enforce byte
    if (st.mode !== "permissive") return await giveUp(`SELinux is still enforcing after the crash (${st.getenforce || st.enforce || "mode unknown"})`);
  } catch (e) {
    return await giveUp((e as Error).message);
  }
  log("SELinux permissive");
  const back = await putPatternBack(dev, fw, sw, log).catch((e: unknown) => { log(`restore failed: ${(e as Error).message}`); return false; });
  await cleanup(dev, sw, log);
  if (!back) throw new Error(`SELinux is permissive${LEFT}`);
  st = await selinuxState(dev, fw);
  if (st.service && st.service !== "running") log(`warning: ${sw.service} is ${st.service} after the restart`);
  return st;
}

/** The switch's chain with a harmless helper, under enforcing SELinux: the kernel's helper copies
 *  the enforce node to a file (it reads 1). Proves the whole way without changing the mode. */
export async function selinuxSelfTest(
  dev: Device, fw: FirmwareInfo, log: (s: string) => void = () => {},
): Promise<{ ok: boolean; read: string; state: SelinuxState }> {
  const sw = requireSwitch(fw);
  let st = await rootState(dev, fw);
  if (st.mode !== "enforcing") throw new Error(`the self-test runs under enforcing SELinux (now ${st.mode})`);
  await plant(dev, sw);
  const end = async (why: string): Promise<never> => {
    await removeFifo(dev, sw).catch(() => {});
    const back = await putPatternBack(dev, fw, sw, log).catch((e: unknown) => { log(`restore failed: ${(e as Error).message}`); return false; });
    await cleanup(dev, sw, log);
    throw new Error(why + (back ? "" : LEFT));
  };
  let read = "";
  try {
    await plantFifo(dev, sw, SWITCH_FILES.test);
    log(`restarting ${sw.service}: its start-up scan runs the test payload as sel_services`);
    const armed = await runPayload(dev, sw, "armed: ", log);
    if (armed !== TEST_LINE(sw)) return await end(`the payload could not arm core_pattern (${armed || "it did not run"})`);
    await crash(dev);
    // the kernel does not wait for the helper (core_pipe_limit 0): give it a moment
    for (const end = Date.now() + 3000; !(read = (await dev.sh(`cat ${shq(`${sw.stage_dir}/${SWITCH_FILES.k0}`)} 2>/dev/null`)).out.trim()) && Date.now() < end;)
      await sleep(100);
    st = await selinuxState(dev, fw);
    if (st.mode !== "enforcing") return await end(`the self-test changed SELinux to ${st.mode}`);
  } catch (e) {
    return await end((e as Error).message);
  }
  const ok = read === "1";
  log(ok ? "the kernel ran the helper: it read the enforce node as 1" : `the helper left ${read || "nothing"} (expected 1)`);
  const back = await putPatternBack(dev, fw, sw, log).catch((e: unknown) => { log(`restore failed: ${(e as Error).message}`); return false; });
  await cleanup(dev, sw, log);
  if (!back) throw new Error(`self-test ${ok ? "passed" : "failed"}${LEFT}`);
  return { ok, read, state: st };
}

/** Back to enforcing while permissive (the shell may write the node then); nothing to do otherwise. */
export async function selinuxEnforcing(dev: Device, fw: FirmwareInfo): Promise<SelinuxState> {
  const st = await selinuxState(dev, fw);
  if (st.mode !== "permissive") return st;
  await dev.sh(`echo 1 > ${shq(ENFORCE)}`);
  return selinuxState(dev, fw);
}
