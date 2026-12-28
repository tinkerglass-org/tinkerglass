// Host tests for PC Display's wireless companion service (UDP discovery + read-only HTTP info/DVR).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import dgram from "node:dgram";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("companion.h compiles cleanly with -Wall -Wextra -Werror and serves UDP discovery + HTTP info/DVR safely", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-companion-test-"));
  const dvrDir = join(dir, "dvr");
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
    execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-I", bridgeDir, harnessSrc, "-lpthread", "-o", harnessBin], { stdio: "pipe" });

    // Create sample DVR clips and a non-video file that must be ignored
    execFileSync("mkdir", ["-p", dvrDir]);
    writeFileSync(join(dvrDir, "DJI_0001.MP4"), "FAKE-MP4-CLIP-PAYLOAD");
    writeFileSync(join(dvrDir, "secret.txt"), "not a video");

    const udpPort = await freeUdpPort();
    const httpPort = await freeTcpPort();
    proc = spawn(harnessBin, ["4175", String(udpPort), String(httpPort)], {
      env: { ...process.env, TG_DVR_DIR: dvrDir },
      stdio: "ignore",
    });

    // Wait briefly for sockets to bind
    await new Promise((r) => setTimeout(r, 150));

    // 1. UDP discovery (both TGCAST? and G3CAST? compatibility probes)
    assert.equal(await udpQuery(udpPort, "TGCAST?"), `TGCAST! 4175 ${httpPort} Goggles3`);
    assert.equal(await udpQuery(udpPort, "G3CAST?"), `G3CAST! 4175 ${httpPort} Goggles3`);

    // 2. HTTP /api/info
    const infoRes = await httpGet(httpPort, "/api/info");
    assert.equal(infoRes.status, 200);
    const info = JSON.parse(infoRes.body.toString("utf8"));
    assert.equal(info.model, "DJI Goggles 3");
    assert.equal(info.stream_port, 4175);
    assert.equal(info.http_port, httpPort);

    // 3. HTTP /api/dvr lists only video files
    const listRes = await httpGet(httpPort, "/api/dvr");
    assert.equal(listRes.status, 200);
    const list = JSON.parse(listRes.body.toString("utf8"));
    assert.equal(list.clips.length, 1);
    assert.equal(list.clips[0].name, "DJI_0001.MP4");

    // 4. HTTP /api/dvr/0 streams exact file bytes
    const dlRes = await httpGet(httpPort, "/api/dvr/0");
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.body.toString("utf8"), "FAKE-MP4-CLIP-PAYLOAD");
    assert.match(String(dlRes.headers["content-disposition"]), /DJI_0001\.MP4/);

    // 5. Rejects path traversal and non-integer IDs
    const bad1 = await httpGet(httpPort, "/api/dvr/../../etc/passwd");
    assert.equal(bad1.status, 400);
    const bad2 = await httpGet(httpPort, "/api/dvr/0/../secret.txt");
    assert.equal(bad2.status, 400);
    const missing = await httpGet(httpPort, "/api/dvr/9");
    assert.equal(missing.status, 404);
  } finally {
    proc?.kill("SIGTERM");
    rmSync(dir, { recursive: true, force: true });
  }
});
