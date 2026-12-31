// `tg dev permissive` on the SDR Transmission 2: the switch to permissive SELinux from the root shell
// (host/core/src/selinux.ts), against a fake unit: su may not read the mode or core_pattern while
// enforcing, the restarted daemon's scan sources the FIFO's named payload from the stage dir, and
// a crash makes the kernel run the armed line. Both the chain (helmet-mod's
// tools/sdr2_selinux_permissive.py) and this tg port were validated on hardware (2026-12-24, build 35728).
import assert from "node:assert/strict";
import { test } from "node:test";
import { firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { SWITCH_FILES as F, fifoName, selinuxEnforcing, selinuxPermissive, selinuxSelfTest, selinuxState } from "../src/selinux.ts";

const STOCK = "/blackbox/system/coredump/flight0049.core.%n.%p.%e.%i.%tS";
const PATTERN = "/proc/sys/kernel/core_pattern", ENFORCE = "/sys/fs/selinux/enforce";

function fakeSdr2(o: { payloadRuns?: number; flips?: boolean; uid?: string; shellRestore?: boolean } = {}) {
  const fw = firmwareInfo("01.03.0603", "dt501");
  const sw = fw.selinuxSwitch!;
  const st = {
    enforcing: true, pattern: STOCK, service: "running", log: "", files: new Set<string>(), fifo: "", k0: "",
    restarts: 0, crashes: 0, armed: [] as string[],
  };
  /** The armed lines the payload would write, from what su planted (the `echo "…" > core_pattern` of each). */
  const armedLines = (plant: string) => [...plant.matchAll(/echo "([^"]+)" > \/proc\/sys\/kernel\/core_pattern/g)].map((m) => m[1]);
  const helper = (line: string) => {
    if (line.includes(" of=")) { if (o.flips !== false) st.enforcing = false; }
    else st.k0 = st.enforcing ? "1" : "0";
  };
  /** The daemon's start-up scan: rm -rf of the FIFO's name runs it as sel_services, then the folder goes. */
  const scan = (plant: string) => {
    const script = /\$\{S\}([^${}]+)$/.exec(st.fifo)?.[1];
    st.fifo = "";
    if (o.payloadRuns === 0 || !script || !st.files.has(script)) return;
    if (script === F.back) {
      st.pattern = STOCK;
      st.log += `== back: uid=0 ctx=u:r:sel_services:s0\nback: ${STOCK}\n`;
      return;
    }
    const line = armedLines(plant)[script === F.on ? 0 : 1];
    st.files.add(F.stock);
    st.pattern = line;
    st.armed.push(line);
    st.log += `== ${script === F.on ? "on" : "test"}: uid=0 ctx=u:r:sel_services:s0\narmed: ${line}\n`;
  };
  let plant = "";
  const dev: Device & { commands: string[]; st: typeof st } = {
    label: "fake SDR 2", commands: [], st,
    async push() { throw new Error("unexpected push"); },
    async pull() { throw new Error("unexpected pull"); },
    async sh(cmd): Promise<ShellResult> {
      dev.commands.push(cmd);
      const ok = (out = "", code = 0): ShellResult => ({ out, code });
      if (cmd.includes('echo "uid=')) {
        const e = st.enforcing;
        return ok([
          `uid=${o.uid ?? "0"}`, "ctx=u:r:su:s0",
          `ge=${e ? "getenforce: Permission denied" : "Permissive"}`,
          `enf=${e ? `cat: ${ENFORCE}: Permission denied` : "0"}`,
          `cp=${e ? `cat: ${PATTERN}: Permission denied` : st.pattern}`,
          `svc=${st.service}`,
        ].join("\n") + "\n");
      }
      if (cmd === `setprop ctl.restart ${sw.service}`) { st.restarts++; scan(plant); return ok(); }
      if (cmd.includes("mkfifo ")) { st.fifo = /mkfifo '([^']+)'/.exec(cmd)![1]; return ok("mkfifo_rc=0\n"); }
      if (cmd.includes("kill -11")) { st.crashes++; if (st.pattern.startsWith("|")) helper(st.pattern); return ok("", 139); }
      if (cmd.includes("printf 0 >")) {
        plant = cmd;
        for (const n of [F.zero, F.on, F.test, F.back]) st.files.add(n);
        for (const n of [F.log, F.stock, F.k0]) st.files.delete(n);
        st.log = ""; st.k0 = "";
        return ok([F.zero, F.on, F.test, F.back].map((n) => `-rw-r--r-- root root 0 ${n}`).join("\n") + "\n");
      }
      if (cmd.startsWith("rm -rf")) {
        if (cmd.includes("rm -f ")) st.files.clear();
        st.fifo = "";
        return ok();
      }
      const cat = /^cat '?([^' ]+)'? (?:2>&1|2>\/dev\/null)$/.exec(cmd);
      if (cat) {
        const path = cat[1];
        if (path === `${sw.stage_dir}/${F.log}`) return ok(st.log);
        if (path === `${sw.stage_dir}/${F.stock}`) return st.files.has(F.stock) ? ok(STOCK) : ok("", 1);
        if (path === `${sw.stage_dir}/${F.k0}`) return st.k0 ? ok(`${st.k0}\n`) : ok("", 1);
      }
      if (cmd.startsWith("{ cat ") && / > '?\/proc\/sys\/kernel\/core_pattern'?; \}/.test(cmd)) {
        if (st.enforcing || o.shellRestore === false) return ok(`sh: cannot create ${PATTERN}: Permission denied\nnow=cat: ${PATTERN}: Permission denied\n`);
        st.pattern = STOCK;
        return ok(`now=${st.pattern}\n`);
      }
      if (cmd === `echo 1 > ${ENFORCE}` || cmd === `echo 1 > '${ENFORCE}'`) { st.enforcing = true; return ok(); }
      return ok();
    },
  };
  return { dev, fw, sw };
}

const firstIndex = (dev: { commands: string[] }, re: RegExp) => dev.commands.findIndex((c) => re.test(c));

test("permissive: the payload arms core_pattern, a crash lets the kernel helper write the enforce node, the shell puts core_pattern back, nothing planted stays", async () => {
  const { dev, fw } = fakeSdr2();
  const logs: string[] = [];
  const s = await selinuxPermissive(dev, fw, (l) => logs.push(l));
  assert.deepEqual([s.mode, s.corePattern, s.service, s.uid], ["permissive", STOCK, "running", "0"]);
  assert.deepEqual([dev.st.enforcing, dev.st.pattern, dev.st.restarts, dev.st.crashes], [false, STOCK, 1, 1]);
  assert.equal(dev.st.armed.length, 1);
  assert.match(dev.st.armed[0], /^\|\/system\/bin\/toybox dd if=\/factory_data\/camera\/tg_sel_zero of=\/sys\/fs\/selinux\/enforce$/);
  // one after the other: plant, FIFO, restart, crash, core_pattern back from the shell, cleanup
  const order = [/printf 0 >/, /mkfifo /, /^setprop ctl\.restart/, /kill -11/, /^\{ cat .*core_pattern/, /^rm -rf .*; rm -f /].map((re) => firstIndex(dev, re));
  assert.ok(order.every((i) => i >= 0), `every step ran (${order.join(",")})`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, "in this order");
  assert.match(logs.join("\n"), /core_pattern put back from the shell/);
  assert.deepEqual([dev.st.files.size, dev.st.fifo], [0, ""]);
  // what su planted: the payload sources with the daemon's cwd for the slash, and never setenforce
  const plant = dev.commands.find((c) => c.includes("printf 0 >"))!;
  assert.ok(!plant.includes("setenforce"));
  assert.ok(dev.commands.some((c) => c.includes(`mkfifo '${fifoName(fw.selinuxSwitch!, F.on)}'`)));
});

test("a daemon that does not run the payload: core_pattern is untouched, everything planted goes, and the error says why", async () => {
  const { dev, fw, sw } = fakeSdr2({ payloadRuns: 0 });
  await assert.rejects(selinuxPermissive(dev, { ...fw, selinuxSwitch: { ...sw, payload_wait_ms: 600 } }),
    /did not run the payload within 1 s/);
  assert.deepEqual([dev.st.enforcing, dev.st.pattern, dev.st.restarts, dev.st.crashes], [true, STOCK, 1, 0]);
  assert.deepEqual([dev.st.files.size, dev.st.fifo], [0, ""]);
});

test("a crash that leaves enforcing: the payload puts core_pattern back (the shell may not while enforcing) before the error", async () => {
  const { dev, fw } = fakeSdr2({ flips: false });
  const logs: string[] = [];
  await assert.rejects(selinuxPermissive(dev, fw, (l) => logs.push(l)), /^Error: SELinux is still enforcing after the crash \(getenforce: Permission denied\)$/);
  assert.deepEqual([dev.st.enforcing, dev.st.pattern, dev.st.restarts], [true, STOCK, 2]);
  assert.match(logs.join("\n"), /core_pattern put back through the payload/);
  assert.deepEqual([dev.st.files.size, dev.st.fifo], [0, ""]);
});

test("permissive, but the shell's write to core_pattern is refused: the payload puts it back", async () => {
  const { dev, fw } = fakeSdr2({ shellRestore: false });
  const logs: string[] = [];
  const s = await selinuxPermissive(dev, fw, (l) => logs.push(l));
  assert.equal(s.mode, "permissive");
  assert.deepEqual([dev.st.pattern, dev.st.restarts], [STOCK, 2]);
  assert.match(logs.join("\n"), /put back through the payload/);
  assert.deepEqual([dev.st.files.size, dev.st.fifo], [0, ""]);
});

test("the self-test arms the harmless helper: it reads the enforce node as 1, enforcing stays, the payload puts core_pattern back", async () => {
  const { dev, fw } = fakeSdr2();
  const t = await selinuxSelfTest(dev, fw);
  assert.deepEqual([t.ok, t.read, t.state.mode], [true, "1", "enforcing"]);
  assert.deepEqual([dev.st.enforcing, dev.st.pattern, dev.st.restarts, dev.st.crashes], [true, STOCK, 2, 1]);
  assert.equal(t.state.corePattern, null, "still unreadable: still enforcing");
  assert.match(dev.st.armed[0], /^\|\/system\/bin\/toybox cp \/sys\/fs\/selinux\/enforce \/factory_data\/camera\/tg_sel_k0$/);
  assert.deepEqual([dev.st.files.size, dev.st.fifo], [0, ""]);
});

test("status and enforcing: the denials are what enforcing looks like; from permissive the shell writes the node", async () => {
  const { dev, fw } = fakeSdr2();
  const s = await selinuxState(dev, fw);
  assert.deepEqual([s.mode, s.uid, s.context, s.corePattern, s.service], ["enforcing", "0", "u:r:su:s0", null, "running"]);
  dev.st.enforcing = false;
  const before = await selinuxState(dev, fw);
  assert.deepEqual([before.mode, before.corePattern], ["permissive", STOCK]);
  const after = await selinuxEnforcing(dev, fw);
  assert.deepEqual([after.mode, after.corePattern], ["enforcing", null]);
  assert.ok(dev.commands.includes(`echo 1 > '${ENFORCE}'`), "the shell writes the enforce node");
});

test("goggles without the switch and a shell that is not root are refused before anything is planted", async () => {
  await assert.rejects(selinuxPermissive(fakeSdr2().dev, firmwareInfo("01.00.1600", "zv902")),
    /DJI Goggles 3: no switch from the root shell is known; these goggles turn permissive by their enforce byte/);
  await assert.rejects(selinuxPermissive(fakeSdr2().dev, firmwareInfo("01.00.0900", "zv300")), /DJI Goggles N3: no switch from the root shell is known$/);
  const { dev, fw } = fakeSdr2({ uid: "2000" });
  await assert.rejects(selinuxPermissive(dev, fw), /the ADB shell is not root \(uid 2000\): Settings -> USB mode -> UVC/);
  await assert.rejects(selinuxSelfTest(dev, fw), /not root/);
  assert.deepEqual([dev.st.restarts, dev.st.files.size], [0, 0]);
});

test("the contract's facts, and the FIFO's name: a shell line that sources the payload from the stage dir", () => {
  const fw = firmwareInfo("01.03.0603", "dt501");
  assert.deepEqual(fw.selinuxSwitch && [fw.selinuxSwitch.method, fw.selinuxSwitch.service, fw.selinuxSwitch.flow_dir, fw.selinuxSwitch.stage_dir, fw.selinuxSwitch.helper],
    ["core_pattern", "dji_blackbox_v2", "/blackbox/system/data_flow_folder", "/factory_data/camera", "/system/bin/toybox"]);
  assert.equal(firmwareInfo("01.00.1600", "zv902").selinuxSwitch, null);
  assert.equal(firmwareInfo("01.00.0900", "zv300").selinuxSwitch, null);
  assert.equal(fifoName(fw.selinuxSwitch!, F.on), "x;S=$(pwd);S=${S:0:1};. ${S}factory_data${S}camera${S}tg_sel_on.sh");
  assert.ok(!fifoName(fw.selinuxSwitch!, F.on).includes("/"), "a file name");
});
