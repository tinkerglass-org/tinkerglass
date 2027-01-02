// Goggles 2 fields tests: unsupported builds stay read-only over ADB without a server, a verified
// build uses its own zv900 bundle/server, and settings are read from /data/tinkerglass.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BUNDLE_SCHEMA, sha256Hex, writeBundle } from "../../core/src/bundle.ts";
import { device } from "../../core/src/contract.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

function fakeAdb(dir: string, opts: { build: string; link?: boolean; mode?: "Enforcing" | "Permissive" | "Permission denied" }): string {
  const logFile = join(dir, "adb.log");
  const linkScript = join(dir, "fake-link.mjs");
  if (opts.link) {
    writeFileSync(linkScript, `import { createServer } from "node:net";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { frame, FrameReader, PROTOCOL } from ${JSON.stringify(join(ROOT, "host/core/src/link.ts"))};
import { ClientMessage, Code, ServerMessage, Status, TgdStatus } from ${JSON.stringify(join(ROOT, "host/core/src/gen/tinkerglass-control.ts"))};
const [sockName, statePath] = process.argv.slice(2);
const state = JSON.parse(readFileSync(statePath, "utf8"));
const readStatus = () => {
  const s = JSON.parse(readFileSync(state.statusFile, "utf8"));
  if (Array.isArray(s.mods)) s.mods = s.mods.map((m) => ({ ...m, kind: m.kind === "core" ? 1 : m.kind === "mod" ? 2 : m.kind }));
  return s;
};
const server = createServer((conn) => {
  const reader = new FrameReader();
  const send = (msg) => conn.write(frame(ServerMessage.encode(msg).finish()));
  conn.on("data", (chunk) => {
    for (const { payload } of reader.push(new Uint8Array(chunk))) {
      const m = ClientMessage.decode(payload);
      if (m.body?.$case === "hello") {
        send({ body: { $case: "welcome", value: { protocol: PROTOCOL, version: "0.5.0" } } });
      } else if (m.body?.$case === "request") {
        const req = m.body.value;
        if (req.body?.$case === "status") {
          const tgdStatus = { ...TgdStatus.decode(new Uint8Array()), ...readStatus() };
          send({ body: { $case: "response", value: { id: req.id, code: Code.OK, message: "", body: { $case: "status", value: { ...Status.decode(new Uint8Array()), version: "0.5.0", apps: [], tgdStatus, nowMs: Date.now() } } } } });
        } else if (req.body?.$case === "readFile") {
          const { path, offset, length } = req.body.value;
          appendFileSync(state.readLog, path + "\\n");
          const file = state.files[path] ?? Object.entries(state.files).find(([k]) => path.endsWith(k))?.[1];
          if (!file) {
            send({ body: { $case: "response", value: { id: req.id, code: Code.OK, message: "", body: { $case: "file", value: { exists: false, size: 0, offset: 0, data: new Uint8Array() } } } } });
          } else {
            const bytes = new Uint8Array(readFileSync(file));
            const start = Number(offset || 0);
            send({ body: { $case: "response", value: { id: req.id, code: Code.OK, message: "", body: { $case: "file", value: { exists: true, size: bytes.length, offset: start, data: bytes.subarray(start, length ? start + Number(length) : undefined) } } } } });
          }
        } else if (req.body?.$case === "diskUsage") {
          send({ body: { $case: "response", value: { id: req.id, code: Code.OK, message: "", body: { $case: "diskUsage", value: { mounts: [
            { device: "/dev/block/x", path: "/data", totalKb: 100, usedKb: 50, availKb: 50 },
          ] } } } } });
        } else if (req.body?.$case === "getConfig") {
          const mod = req.body.value.mod || "sounds";
          const values = Object.entries(state.config?.[mod] ?? {}).map(([key, value]) => ({ key, value }));
          send({ body: { $case: "response", value: { id: req.id, code: Code.OK, message: "", body: { $case: "config", value: { mods: [{ mod, values }] } } } } });
        } else if (req.body?.$case === "setConfig") {
          const { mod, values, apply } = req.body.value;
          state.config ??= {};
          state.config[mod] = Object.fromEntries(values.map((v) => [v.key, v.value]));
          writeFileSync(statePath, JSON.stringify(state));
          send({ body: { $case: "response", value: { id: req.id, code: Code.OK, message: "", body: { $case: "configSet", value: { values, reloadNeeded: false, reloading: false } } } } });
        } else {
          appendFileSync(state.readLog, "request:" + (req.body?.$case ?? "?") + "\\n");
          send({ body: { $case: "response", value: { id: req.id, code: Code.UNKNOWN_REQUEST, message: "unexpected request", body: undefined } } });
        }
      }
    }
  });
});
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  writeFileSync(state.portFile, String(typeof addr === "object" && addr ? addr.port : 0));
  process.stdout.write("listening " + sockName + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.close(); process.exit(0); });
`);
  }
  const adb = join(dir, "adb");
  writeFileSync(adb, `#!/bin/sh
echo "$@" >> "$ADB_LOG"
case "$1" in
  version) echo "Android Debug Bridge"; exit 0 ;;
  devices) printf 'List of devices attached\\nfake device\\n'; exit 0 ;;
  -s) shift 2 ;;
esac
if [ "$1" = forward ]; then
  if [ "$2" = --remove ]; then exit 0; fi
  cat "$PORT_FILE"
  echo ""
  exit 0
fi
if [ "$1" = push ]; then exit 0; fi
if [ "$1" = shell ]; then
  if [ "$2" = "-T" ]; then
    ${opts.link ? `sock=$(printf '%s' "$3" | sed -n 's/.*--socket \\([^ ]*\\).*/\\1/p')
    exec ${JSON.stringify(process.execPath)} ${JSON.stringify(linkScript)} "$sock" "$LINK_STATE"` : `exit 1`}
  fi
  cmd="$2"
  case "$cmd" in
    *getprop*ro.product.device*) printf '%s\\n__tg_rc=0\\n' "\${FAKE_MODEL:-e3t_zv900}"; exit 0 ;;
    *getprop*ro.product.name*) printf 'e3t_zv900\\n__tg_rc=0\\n'; exit 0 ;;
    *getprop*ro.dji.build.version*) printf '%s\\n__tg_rc=0\\n' "$FAKE_G2_BUILD"; exit 0 ;;
    *getprop*init.svc.dji_glasses*) printf 'running\\n__tg_rc=0\\n'; exit 0 ;;
    *getenforce*) printf '${opts.mode ?? "Permissive"}\\n__tg_rc=${opts.mode === "Permission denied" ? 1 : 0}\\n'; exit "\${FAKE_ADB_RC:-0}" ;;
    *boot_id*) if [ "$CHANGE_BOOT" = 1 ] && [ -f "$ADB_LOG.seen" ]; then
        printf '00000000-aaaa-4111-8000-aaaaaaaaaaaa\\n__tg_rc=0\\n'; exit 0
      fi
      : > "$ADB_LOG.seen"
      printf '%s\\n__tg_rc=%s\\n' "$FAKE_BOOT" "$FAKE_BOOT_RC"; exit 0 ;;
    *grep*"/proc/mounts"*) printf 'tmpfs /tmp %s 0 0\\n__tg_rc=0\\n' "$FAKE_RAM_FS"; exit 0 ;;
    *"-w "*"tmp"*"-x "*"tmp"*) printf '__tg_rc=%s\\n' "$FAKE_RAM_RC"; exit 0 ;;
    *"df -k /data"*) printf 'x /data ext4 100 50 50 50%% /data\\n__tg_rc=0\\n'; exit 0 ;;
    *grep*\\ /data\\ *) printf '/dev/block/x /data ext4 ro 0 0\\n__tg_rc=0\\n'; exit 0 ;;
    *) printf '__tg_rc=0\\n'; exit 0 ;;
  esac
fi
echo 'unexpected device command' >&2
exit 1
`);
  chmodSync(adb, 0o755);
  return adb;
}

async function g2Bundle(dir: string, version = "0.5.0"): Promise<string> {
  const data = new TextEncoder().encode("runtime");
  const sha256 = await sha256Hex(data);
  const entries = [
    { path: device.files.tgd, mode: "0755" as const, label: "exec" as const },
    { path: device.files.loader, mode: "0644" as const, label: "lib" as const },
    { path: device.files.link, mode: "0755" as const, label: "exec" as const },
  ].map((entry) => ({ ...entry, size: data.length, sha256 }));
  const zip = join(dir, "tinkerglass-zv900.zip");
  writeFileSync(zip, writeBundle({
    schema: BUNDLE_SCHEMA, name: "tinkerglass", version, sdk: device.sdk, platform: "zv900",
    runtime: { files: entries }, mods: [],
  }, new Map(entries.map((entry) => [entry.path, data]))));
  return zip;
}

function run(adb: string, args: string[], dir: string, extra: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [join(ROOT, "host/cli/src/main.ts"), ...args], {
    cwd: ROOT, encoding: "utf8",
    env: { ...process.env, ADB: adb, ANDROID_SERIAL: "fake", ADB_LOG: join(dir, "adb.log"), ...extra },
  });
}

test("an unsupported Goggles 2 build is read-only: status and doctor work over ADB, no server is started", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-g2-readonly-"));
  try {
    const adb = fakeAdb(dir, { build: "10.00.81.97", mode: "Enforcing" });
    const status = run(adb, ["status", "--json"], dir, { FAKE_G2_BUILD: "10.00.81.97" });
    assert.equal(status.status, 0, status.stdout + status.stderr);
    const s = JSON.parse(status.stdout) as { installed: boolean; readOnly: boolean; firmware: { platform: string; version: string; build: string; platformSupported: boolean } };
    assert.deepEqual([s.installed, s.readOnly, s.firmware.platform, s.firmware.version, s.firmware.build, s.firmware.platformSupported],
      [false, true, "zv900", "01.14.0000", "10.00.81.97", false]);
    assert.match(status.stdout, /no verified data-only runtime or SELinux switch/);

    const doctor = run(adb, ["doctor", "--json"], dir, { FAKE_G2_BUILD: "10.00.81.97" });
    assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
    const checks = (JSON.parse(doctor.stdout) as { checks: { name: string; ok: boolean; detail: string }[] }).checks;
    const check = (name: string) => checks.find((c) => c.name === name);
    assert.equal(check("goggles")?.detail, "ADB (read-only)");
    assert.match(check("firmware")?.detail ?? "", /01\.14\.0000 \(zv900, build 10\.00\.81\.97, untested\)/);
    assert.match(check("selinux")?.detail ?? "", /enforcing \(not switched: no verified Goggles 2 build\/switch in this build\)/);
    assert.match(check("mods")?.detail ?? "", /not supported on DJI Goggles 2 build 10\.00\.81\.97 in this build; nothing was changed/);
    assert.equal(check("/vendor read-only"), undefined, "no /vendor row for Goggles 2");
    assert.match(check("free space")?.detail ?? "", /\/data/);
    assert.match(check("stock UI service")?.detail ?? "", /init\.svc\.dji_glasses=running/);
    const log = readFileSync(join(dir, "adb.log"), "utf8");
    assert.doesNotMatch(log, /shell -T|forward|push |chmod |mkdir | devmem |setenforce/);

    const config = run(adb, ["config", "sounds", "--json"], dir, { FAKE_G2_BUILD: "10.00.81.97" });
    assert.equal(config.status, 1);
    assert.match(JSON.parse(config.stdout).error, /DJI Goggles 2 build 10\.00\.81\.97 has no verified data-only runtime/);
    assert.doesNotMatch(readFileSync(join(dir, "adb.log"), "utf8"), /shell -T|forward/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a verified Goggles 2 build uses its zv900 bundle, reports the data layout and reads settings under /data", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-g2-cli-"));
  try {
    const adb = fakeAdb(dir, { build: "10.00.81.84", link: true });
    const zip = await g2Bundle(dir);
    const portFile = join(dir, "port"), readLog = join(dir, "reads.log"), stateFile = join(dir, "link-state.json");
    const statusFile = join(dir, "status.json"), settingsFile = join(dir, "settings");
    writeFileSync(settingsFile, "tinkerglass-settings\t1\nmod\tsounds\tSounds\nenum\tsounds\tsound\tOff\tSound\tOff|On\nbool\tsounds\tall\t1\tApply to all\n");
    writeFileSync(readLog, "");
    writeFileSync(statusFile, JSON.stringify({
      tgd: "0.5.0", installed: true, version: "0.5.0", dir: "v0.5.0-12345678",
      mods: [{ id: "sounds", version: "1.0.0", kind: "mod" }], otherVersions: [], tree: "",
      bootStartInstalled: false, bootTrigger: false, armed: false, disabled: false, attempts: 0, attemptsMax: 2,
      usb: { enabled: false, active: false, restart: false }, build: { current: "10.00.81.84", installed: "10.00.81.84" },
      lastBoot: "", lastCrash: "", session: { running: false }, stockUi: "running",
    }));
    writeFileSync(stateFile, JSON.stringify({
      statusFile, readLog, portFile, files: { "/settings": settingsFile }, config: { sounds: { sound: "Off", all: "1" } },
    }));
    const tmpDir = join(dir, "tmpdir");
    mkdirSync(tmpDir, { recursive: true });
    const env = { FAKE_G2_BUILD: "10.00.81.84", PORT_FILE: portFile, LINK_STATE: stateFile, TMPDIR: tmpDir };

    const status = run(adb, ["status", "--bundle", zip], dir, env);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /install {5}data-only under \/data\/tinkerglass \(no \/vendor writes\)/);
    assert.match(status.stdout, /^ {2}firmware {4}● 01\.12\.0000 {2}supported {2}build 10\.00\.81\.84$/m);
    assert.doesNotMatch(status.stdout, /^ {2}\/vendor/m);
    assert.doesNotMatch(status.stdout, /^ {2}USB mode/m);
    const statusJson = run(adb, ["status", "--bundle", zip, "--json"], dir, env);
    assert.equal(statusJson.status, 0, statusJson.stderr);
    const sj = JSON.parse(statusJson.stdout) as { ok: boolean; installed: boolean; status: { vendor_ro: boolean | null; installed: boolean } };
    assert.deepEqual([sj.ok, sj.installed, sj.status.installed, sj.status.vendor_ro], [true, true, true, null]);

    const doctor = run(adb, ["doctor", "--bundle", zip, "--json"], dir, env);
    assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
    const checks = (JSON.parse(doctor.stdout) as { checks: { name: string; detail: string }[] }).checks;
    assert.match(checks.find((c) => c.name === "firmware")?.detail ?? "", /01\.12\.0000 \(zv900, supported; latest 01\.1[25]\.0000, build 10\.00\.81\.84\)/);
    assert.equal(checks.find((c) => c.name === "install")?.detail, "data-only under /data/tinkerglass (no /vendor writes)");
    assert.equal(checks.find((c) => c.name === "/vendor read-only"), undefined);
    assert.match(checks.find((c) => c.name === "free space")?.detail ?? "", /\/data$/);

    const config = run(adb, ["config", "sounds", "--bundle", zip, "--json"], dir, env);
    assert.equal(config.status, 0, config.stdout + config.stderr);
    assert.deepEqual(JSON.parse(config.stdout).config, { sound: "Off", all: "1" });
    const reads = readFileSync(readLog, "utf8");
    assert.match(reads, /\/data\/tinkerglass\/current\/settings/);
    assert.doesNotMatch(reads, /\/vendor\/tinkerglass\/current\/settings/);
    const changed = run(adb, ["config", "sounds", "sound=On", "--bundle", zip, "--json"], dir, env);
    assert.equal(changed.status, 0, changed.stdout + changed.stderr);
    assert.match(readFileSync(stateFile, "utf8"), /"sound":"On"/);

  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("G2 read-only status distinguishes kernel boots without exposing the raw ID", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-g2-boot-"));
  try {
    const build = "10.00.81.98", adb = fakeAdb(dir, { build, mode: "Permission denied" });
    function tag(id: string, rc = "0") {
      const result = run(adb, ["status", "--json"], dir, { FAKE_G2_BUILD: build, FAKE_BOOT: id, FAKE_BOOT_RC: rc });
      assert.equal(result.status, 0, result.stderr);
      const status = JSON.parse(result.stdout);
      assert.deepEqual([status.readOnly, status.installationKnown, status.selinux], [true, false, "unreadable"]);
      assert.ok(!result.stdout.includes(id));
      return status.bootTag;
    }
    const id = "11223344-abcd-4177-8100-123456789abc";
    const first = tag(id);
    assert.match(first, /^[a-f0-9]{16}$/);
    assert.equal(tag(id.toUpperCase()), first);
    const second = tag(id.replace("1122", "7788"));
    assert.match(second, /^[a-f0-9]{16}$/);
    assert.notEqual(second, first);
    assert.equal(tag(id, "1"), null);
    assert.equal(tag("invalid-reply"), null);
    assert.doesNotMatch(readFileSync(join(dir, "adb.log"), "utf8"), /shell -T|forward|push |chmod |mkdir | devmem |setenforce/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("manual G2 plain diagnostics stay read-only and a denied state also blocks an explicit bundle", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-g2-inspect-"));
  try {
    const build = "10.00.81.98", env = { FAKE_G2_BUILD: build };
    const bundle = await g2Bundle(dir);
    for (const mode of ["Permissive", "Permission denied", "Enforcing"] as const) {
      const adb = fakeAdb(dir, { build, mode });
      const options = mode === "Permissive" ? [] : ["--bundle", bundle];
      const status = run(adb, ["status", "--json", ...options], dir, env);
      assert.equal(status.status, 0, status.stdout + status.stderr);
      const s = JSON.parse(status.stdout);
      assert.deepEqual([s.readOnly, s.installationKnown, s.status, s.firmware.version, s.firmware.bootStart],
        [true, false, null, "01.15.0000", false]);
      assert.equal(s.selinux, mode === "Permission denied" ? "unreadable" : mode.toLowerCase());
      assert.equal(s.query, mode === "Permission denied" ? "denied" : "ok");
      if (mode === "Permission denied") assert.match(s.reason, /live mode is unknown.*Mode query denied/);
      if (mode === "Enforcing") assert.match(s.reason, /reported SELinux Enforcing/);
      const doctor = run(adb, ["doctor", "--json", ...options], dir, {
        ...env, FAKE_RAM_FS: mode === "Enforcing" ? "ext4 rw" : "tmpfs rw,seclabel",
        FAKE_RAM_RC: mode === "Permission denied" ? "1" : "0",
      });
      assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
      assert.match(doctor.stdout, /ADB \(read-only\)/);
      const checks = JSON.parse(doctor.stdout).checks as { name: string; ok: boolean; detail: string }[];
      if (mode === "Permission denied") assert.match(checks.find(c => c.name === "selinux")?.detail ?? "", /mode query denied/);
      const ram = checks.find(c => c.name === "analog RAM");
      assert.equal(ram?.ok, mode === "Permissive");
      assert.match(ram?.detail ?? "", mode === "Permission denied" ? /tmpfs.*access no/
        : mode === "Enforcing" ? /ext4.*access yes/ : /tmpfs.*access yes/);
      assert.match(checks.find(c => c.name === "install layout")?.detail ?? "", /Persistent app files/);
    }
    const adb = fakeAdb(dir, { build, mode: "Permissive" });
    const ro = run(adb, ["doctor", "--json"], dir, { ...env, FAKE_RAM_FS: "tmpfs ro,seclabel", FAKE_RAM_RC: "0" });
    assert.equal(ro.status, 0, ro.stdout + ro.stderr);
    const checks = JSON.parse(ro.stdout).checks as { name: string; ok: boolean; detail: string }[];
    const ram = checks.find(c => c.name === "analog RAM");
    assert.equal(ram?.ok, false);
    assert.match(ram?.detail ?? "", /tmpfs \(read-only\)/);
    assert.doesNotMatch(readFileSync(join(dir, "adb.log"), "utf8"), /shell -T|forward|push |chmod |mkdir | devmem |setenforce/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("G2 cold-start checks never attempt a transfer or a service change", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-g2-check-"));
  try {
    const build = "10.00.81.98";
    function check(mode: "Permissive" | "Permission denied" | "Enforcing", overrides = {}, exit = 1) {
      const adb = fakeAdb(dir, { build, mode });
      const env = { FAKE_G2_BUILD: build, FAKE_BOOT: "11223344-abcd-4177-8100-123456789abc",
        FAKE_BOOT_RC: "0", ...overrides };
      rmSync(join(dir, "adb.log.seen"), { force: true });
      const result = run(adb, ["dev", "g2-check", "--json"], dir, env);
      assert.equal(result.status, exit, result.stdout + result.stderr);
      assert.ok(!result.stdout.includes(env.FAKE_BOOT));
      assert.doesNotMatch(readFileSync(join(dir, "adb.log"), "utf8"), /proc\/uptime/);
      return JSON.parse(result.stdout);
    }
    const denied = check("Permission denied");
    assert.deepEqual([denied.ok, denied.readOnly, denied.mode, denied.query, denied.homeRunning],
      [false, true, "unreadable", "denied", true]);
    assert.equal(check("Enforcing").mode, "enforcing");
    assert.equal(check("Permissive", { FAKE_ADB_RC: "1" }).query, "incomplete");
    assert.equal(check("Permissive", {}, 0).ok, true);
    assert.match(check("Permissive", { CHANGE_BOOT: "1" }).error, /boot changed/);
    assert.match(check("Permissive", { FAKE_MODEL: "e3t_zv902" }).error, /exact G2/);
    assert.match(check("Permissive", { FAKE_G2_BUILD: "10.00.81.97" }).error, /no supported manual/);
    assert.doesNotMatch(readFileSync(join(dir, "adb.log"), "utf8"), /shell -T|push |forward|mkdir |chmod |setprop |setenforce|devmem|runcon/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
