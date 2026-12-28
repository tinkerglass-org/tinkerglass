// Host tests for PC Display's wireless companion service (UDP discovery + real G3 telemetry + async HTTP DVR).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import dgram from "node:dgram";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bridgeDir = join(here, "..", "bridge");

async function freeTcpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

async function freeUdpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket("udp4");
    s.bind(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

function httpGet(port: number, path: string): Promise<{ status: number; body: Buffer; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }));
    }).on("error", reject);
  });
}

function udpQuery(port: number, probe: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket("udp4");
    const timer = setTimeout(() => { sock.close(); reject(new Error(`UDP timeout for ${probe}`)); }, 2000);
    sock.on("message", (msg) => {
      clearTimeout(timer);
      sock.close();
      resolve(msg.toString("utf8").trim());
    });
    sock.send(Buffer.from(probe), port, "127.0.0.1", (err) => {
      if (err) { clearTimeout(timer); sock.close(); reject(err); }
    });
  });
}

test("companion.h compiles cleanly with -Wall -Wextra -Werror and serves real G3 telemetry, top-64 DVR, sanitized headers & async downloads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-companion-test-"));
  const root = join(dir, "tgroot");
  const bb = join(root, "blackbox/system");
  const soc = join(root, "sys/devices/platform/soc/f8100000.apb/f8046000.omc");
  const dcim100 = join(root, "mnt/media_rw/sdcard0/DCIM/100MEDIA");
  const dcim101 = join(root, "mnt/media_rw/sdcard0/DCIM/101MEDIA");
  const harnessSrc = join(dir, "harness.c");
  const harnessBin = join(dir, "harness");
  let proc: ReturnType<typeof spawn> | undefined;

  try {
    writeFileSync(harnessSrc, `
#include <signal.h>
#include <stdlib.h>
#include <unistd.h>
#include "companion.h"
static volatile sig_atomic_t g_stop = 0;
static void on_sig(int s) { (void)s; g_stop = 1; }
int main(int argc, char **argv) {
    if (argc < 4) return 2;
    signal(SIGTERM, on_sig);
    signal(SIGINT, on_sig);
    tg_companion_start_ports(atoi(argv[1]), atoi(argv[2]), atoi(argv[3]), &g_stop);
    while (!g_stop) usleep(50000);
    return 0;
}
`);
    execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-Wno-format-truncation", "-I", bridgeDir, harnessSrc, "-lpthread", "-o", harnessBin], { stdio: "pipe" });

    mkdirSync(bb, { recursive: true });
    mkdirSync(soc, { recursive: true });
    mkdirSync(dcim100, { recursive: true });
    mkdirSync(dcim101, { recursive: true });

    writeFileSync(join(bb, "system.log"),
      "12-28 09:00:01 I DUSS7F  : 1,10,real_soc:92,bat_on_charge:0,temperature:260,len:43\n" +
      "12-28 09:00:05 I DUSS7F  : 1,10,real_soc:85,bat_on_charge:1,temperature:270,len:43\n");
    writeFileSync(join(soc, "start"), "1\n");
    writeFileSync(join(soc, "temp0"), "40000\n");
    writeFileSync(join(soc, "temp1"), "44000\n");
    writeFileSync(join(soc, "temp2"), "42000\n");

    // 70 clips across 100MEDIA & 101MEDIA plus an ignored non-video file
    const baseTs = 1_700_000_000;
    writeFileSync(join(dcim100, "secret.txt"), "not a video");
    for (let i = 0; i < 69; i++) {
      const f = join(i < 40 ? dcim100 : dcim101, `DJI_${String(i).padStart(4, "0")}.MP4`);
      writeFileSync(f, `clip-${i}`);
      utimesSync(f, baseTs + i * 10, baseTs + i * 10);
    }
    const newestClip = join(dcim101, 'DJI_"newest".MP4');
    writeFileSync(newestClip, Buffer.alloc(1024 * 1024, 0x41));
    utimesSync(newestClip, baseTs + 9999, baseTs + 9999);

    const udpPort = await freeUdpPort();
    const httpPort = await freeTcpPort();
    proc = spawn(harnessBin, ["4175", String(udpPort), String(httpPort)], {
      env: { ...process.env, TG_ROOT: root },
      stdio: "ignore",
    });

    await new Promise((r) => setTimeout(r, 150));

    // 1. UDP discovery (both TGCAST? and G3CAST? compatibility probes)
    assert.equal(await udpQuery(udpPort, "TGCAST?"), `TGCAST! 4175 ${httpPort} Goggles3`);
    assert.equal(await udpQuery(udpPort, "G3CAST?"), `G3CAST! 4175 ${httpPort} Goggles3`);

    // 2. HTTP /api/info reports real G3 battery & SoC median temperature
    const infoRes = await httpGet(httpPort, "/api/info");
    assert.equal(infoRes.status, 200);
    const info = JSON.parse(infoRes.body.toString("utf8"));
    assert.equal(info.model, "DJI Goggles 3");
    assert.equal(info.stream_port, 4175);
    assert.equal(info.http_port, httpPort);
    assert.equal(info.battery, 85);
    assert.equal(info.cpu_c, 42);
    assert.ok(info.sd_total_mb > 0);

    // 3. HTTP /api/dvr retains the 64 newest clips across subdirectories, newest first
    const listRes = await httpGet(httpPort, "/api/dvr");
    assert.equal(listRes.status, 200);
    const list = JSON.parse(listRes.body.toString("utf8"));
    assert.equal(list.clips.length, 64);
    assert.equal(list.clips[0].name, 'DJI_"newest".MP4');
    assert.equal(list.clips[1].name, "DJI_0068.MP4");
    assert.equal(list.clips[63].name, "DJI_0006.MP4");

    // 4. Async download does not block concurrent /api/info or UDP discovery, and sanitizes filename
    const slowSock = net.connect(httpPort, "127.0.0.1", () => {
      slowSock.write("GET /api/dvr/0 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
    });
    slowSock.pause();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal((await httpGet(httpPort, "/api/info")).status, 200);
    assert.equal(await udpQuery(udpPort, "TGCAST?"), `TGCAST! 4175 ${httpPort} Goggles3`);

    const dlChunks: Buffer[] = [];
    await new Promise<void>((res, rej) => {
      slowSock.on("data", (c) => dlChunks.push(c));
      slowSock.on("error", rej);
      slowSock.on("end", () => res());
      slowSock.resume();
    });
    const dlAll = Buffer.concat(dlChunks);
    const sep = dlAll.indexOf("\r\n\r\n");
    const dlHdr = dlAll.subarray(0, sep).toString("utf8");
    assert.match(dlHdr, /Content-Disposition: attachment; filename="DJI_newest\.MP4"/);
    assert.equal(dlAll.subarray(sep + 4).length, 1024 * 1024);

    // 5. Rejects path traversal and non-integer IDs
    const bad1 = await httpGet(httpPort, "/api/dvr/../../etc/passwd");
    assert.equal(bad1.status, 400);
    const bad2 = await httpGet(httpPort, "/api/dvr/0/../secret.txt");
    assert.equal(bad2.status, 400);
    const missing = await httpGet(httpPort, "/api/dvr/999");
    assert.equal(missing.status, 404);
  } finally {
    proc?.kill("SIGTERM");
    rmSync(dir, { recursive: true, force: true });
  }
});
