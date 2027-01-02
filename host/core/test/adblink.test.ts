// connectAdb: the host's server is pushed when missing or damaged, used as it is otherwise.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { RuntimeRefusal } from "../src/selinux.ts";
import { connectAdb, g2RuntimeProbe, serverPath } from "../src/adblink.ts";
import { device, g2FirmwareInfoFromBuild, type FirmwareInfo } from "../src/contract.ts";
import { parseRc, type Device, type ShellResult } from "../src/device.ts";
import { ClientMessage, FrameReader, PROTOCOL, Role, ServerMessage, frame, type Pipe } from "../src/link.ts";

const sha = (d: Uint8Array) => createHash("sha256").update(d).digest("hex");

test("a truncated or damaged shell reply cannot authorize a G2 launch", () => {
  for (const tail of ["", "0junk", "0\nextra", "256", "-0", "0.1"])
    assert.equal(parseRc("Permissive\n__tg_rc=" + tail).code, -1);
  assert.deepEqual(parseRc("Permissive\r\n__tg_rc=0\r\n"), { out: "Permissive\n", code: 0 });
  assert.equal(parseRc("denied__tg_rc=1\n").code, 1);
});

/** Files in memory; the shell knows the few commands connectAdb runs; the server answers the Hello. */
class Goggles implements Device {
  readonly label = "test";
  readonly files = new Map<string, { data: Uint8Array; mode: number }>();
  pushes = 0;
  started: string[] = [];
  commands: string[] = [];
  product = { code: 0, out: "e3t_zv900" };
  build = { code: 0, out: "10.00.81.84" };
  async sh(cmd: string): Promise<ShellResult> {
    this.commands.push(cmd);
    if (cmd === "getprop ro.product.device") return this.product;
    if (cmd === "getprop ro.dji.build.version") return this.build;
    if (cmd.startsWith("getenforce")) return { out: "Permissive\n", code: 0 };
    let m = /^\[ -x '([^']+)' \] && sha256sum '([^']+)'$/.exec(cmd);
    if (m) {
      const f = this.files.get(m[1]);
      return f && f.mode & 0o100 ? { out: `${sha(f.data)}  ${m[1]}\n`, code: 0 } : { out: "", code: 1 };
    }
    m = /^mv -f '([^']+)' '([^']+)'$/.exec(cmd);
    if (m) {
      this.files.set(m[2], this.files.get(m[1])!);
      this.files.delete(m[1]);
      return { out: "", code: 0 };
    }
    m = /^chmod ([0-7]+) '([^']+)'$/.exec(cmd);
    if (m) {
      const f = this.files.get(m[2]);
      if (f) f.mode = Number.parseInt(m[1], 8);
      return { out: "", code: 0 };
    }
    throw new Error(`unexpected command: ${cmd}`);
  }
  async push(path: string, data: Uint8Array) { this.pushes++; this.files.set(path, { data, mode: 0o644 }); }
  async pull(): Promise<Uint8Array> { throw new Error("no pull"); }
  async connectServer(cmd: string, ready: string, socket: string): Promise<Pipe> {
    this.started.push(cmd);
    assert.equal(cmd, `'${[...this.files.keys()][0]}' --socket ${socket}`);
    assert.equal(ready, `listening ${socket}`);
    assert.match(socket, /^tinkerglass-[0-9a-f]{16}$/);
    const reader = new FrameReader();
    const out: Uint8Array[] = [];
    return {
      async send(d) {
        for (const f of reader.push(d))
          if (ClientMessage.decode(f.payload).body?.$case === "hello")
            out.push(frame(ServerMessage.encode({ body: { $case: "welcome", value: { protocol: PROTOCOL, version: "test" } } }).finish()));
      },
      async recv() { return out.shift() ?? new Promise<Uint8Array>(() => {}); },
      async close() {},
    };
  }
}

test("the server is pushed when missing or damaged, and used as it is when intact", async () => {
  const data = Uint8Array.from({ length: 1000 }, (_, i) => i & 0xff);
  const server = { data, sha256: sha(data) };
  const bin = serverPath(server.sha256);
  const g = new Goggles();
  const connect = async () => (await connectAdb(g, server, Role.CLI, "tg test")).close();

  await connect();
  assert.equal(g.pushes, 1, "missing: pushed");
  assert.deepEqual(g.files.get(bin)?.data, data);
  assert.deepEqual([...g.files.keys()], [bin], "no upload left under its temporary name");

  await connect();
  assert.equal(g.pushes, 1, "intact: used as it is");
  assert.notEqual(g.started[0].split(" ").pop(), g.started[1].split(" ").pop(), "a new socket name each time");

  g.files.set(bin, { data: data.slice(0, 400), mode: 0o755 });
  await connect();
  assert.equal(g.pushes, 2, "cut short: pushed again");
  assert.deepEqual(g.files.get(bin)?.data, data);

  g.files.set(bin, { data, mode: 0o644 });
  await connect();
  assert.equal(g.pushes, 3, "not executable: pushed again");
});

test("an unsupported Goggles 2 build is refused before any push or server; a verified one checks SELinux first and keeps its server in /data/local/tmp", async () => {
  const data = Uint8Array.from({ length: 512 }, (_, i) => i & 0xff);
  const server = { data, sha256: sha(data) };
  const unsupported = new Goggles() as Goggles & { firmware?: FirmwareInfo };
  unsupported.firmware = g2FirmwareInfoFromBuild("10.00.81.97");
  await assert.rejects(connectAdb(unsupported, server, Role.CLI, "tg test"), /no verified data-only runtime/);
  assert.equal(unsupported.pushes, 0, "nothing was pushed");
  assert.equal(unsupported.started.length, 0, "no server was started");
  assert.deepEqual(unsupported.commands, [], "no device command ran");

  const verified = new Goggles() as Goggles & { firmware?: FirmwareInfo };
  verified.firmware = g2FirmwareInfoFromBuild("10.00.81.84");
  await (await connectAdb(verified, server, Role.CLI, "tg test")).close();
  const bin = serverPath(server.sha256, verified.firmware);
  assert.equal(bin, `${device.paths.shell_tmp}/tinkerglass_link-${server.sha256.slice(0, 16)}`);
  assert.ok(!bin.startsWith(device.paths.tmp), "the data tree need not exist before the first install");
  assert.ok(verified.commands[0].startsWith("getenforce"), "the G2 SELinux check runs before any push or server");
  assert.equal(verified.pushes, 1);
  assert.ok(verified.started[0].startsWith(`'${bin}' --socket `), verified.started[0]);
  assert.ok(verified.files.has(bin));
});

test("G2 refuses enforcing or unreadable state before sending the server", async () => {
  const data = new Uint8Array(16);
  for (const result of [{ code: 0, out: "Enforcing" }, { code: 1, out: "Permission denied" },
                        { code: 0, out: "" }, { code: 1, out: "Permissive" }]) {
    const g = Object.assign(new Goggles(), { firmware: g2FirmwareInfoFromBuild("10.00.81.98") });
    g.sh = async cmd => { g.commands.push(cmd); return result; };
    const reason = result.out === "Enforcing" ? /runtime unavailable.*reported SELinux Enforcing/
      : /runtime unavailable.*live mode is unknown/;
    await assert.rejects(connectAdb(g, { data, sha256: sha(data) }, Role.CLI, "test"),
      e => e instanceof RuntimeRefusal && reason.test(e.message));
    assert.deepEqual(g.commands, ["getenforce 2>&1"]);
    assert.equal(g.pushes + g.started.length, 0);
  }
});

test("G2 distinguishes a transport interruption from a server permission refusal", async () => {
  const data = new Uint8Array(16), server = { data, sha256: sha(data) };
  const g = Object.assign(new Goggles(), { firmware: g2FirmwareInfoFromBuild("10.00.81.84") });
  const sh = g.sh.bind(g);
  g.sh = async () => ({ code: -1, out: "Permissive" });
  await assert.rejects(connectAdb(g, server, Role.CLI, "test"), e =>
    e instanceof Error && !(e instanceof RuntimeRefusal) && /query incomplete/.test(e.message));
  assert.equal(g.pushes + g.started.length, 0);
  g.sh = sh;
  g.connectServer = async () => { throw new Error("server: enforcing"); };
  await assert.rejects(connectAdb(g, server, Role.CLI, "test"), e =>
    e instanceof RuntimeRefusal && /server refused.*enforcing or unreadable/.test(e.message));
});

test("G2 distinguishes denied, failed, invalid and interrupted mode queries without assuming access", async () => {
  for (const [code, out, query] of [
    [1, "getenforce: Couldn't get enforcing status: Permission denied", "denied"],
    [-1, "Permissive", "incomplete"],
    [1, "Permissive", "failed"],
    [0, "unknown\nPermissive", "invalid"],
    [0, "", "invalid"],
  ] as const) {
    const result = await g2RuntimeProbe({ sh: async () => ({ code, out }) });
    assert.deepEqual(result, { mode: "unreadable", query });
  }
});

test("G2 verifies the device and exact build again before touching a cached or new server", async () => {
  const data = new Uint8Array(16), server = { data, sha256: sha(data) };
  for (const override of [
    { product: { code: 0, out: "e3t_zv902" } },
    { product: { code: 1, out: "e3t_zv900" } },
    { product: { code: 0, out: "" } },
    { build: { code: 0, out: "10.00.81.84" } },
    { build: { code: 1, out: "10.00.81.98" } },
  ]) {
    for (const cached of [false, true]) {
      const g = Object.assign(new Goggles(), { firmware: g2FirmwareInfoFromBuild("10.00.81.98") }, override);
      if (cached) g.files.set(serverPath(server.sha256, g.firmware), { data, mode: 0o755 });
      await assert.rejects(connectAdb(g, server, Role.CLI, "test"), /missing or changed/);
      assert.equal(g.pushes + g.started.length, 0);
      assert.ok(g.commands.every(c => c === "getenforce 2>&1" || c.startsWith("getprop ")));
    }
  }
});
