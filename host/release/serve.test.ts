import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("static server rejects paths that escape the site directory", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "tinkerglass-release-serve-"));
  const releaseDir = join(temp, "release");
  const servePath = join(releaseDir, "serve.mjs");
  mkdirSync(join(releaseDir, "site"), { recursive: true });
  mkdirSync(join(releaseDir, "site-secret"));
  writeFileSync(join(releaseDir, "site-secret", "file"), "secret");
  copyFileSync(new URL("./serve.mjs", import.meta.url), servePath);

  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") {
        probe.close();
        reject(new Error("could not allocate test port"));
        return;
      }
      probe.close((err) => (err ? reject(err) : resolve(address.port)));
    });
  });
  const server = spawn(process.execPath, [servePath, String(port)], { stdio: "ignore" });
  t.after(async () => {
    if (server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
    rmSync(temp, { recursive: true, force: true });
  });

  const request = () => new Promise<number>((resolve, reject) => {
    const req = get({ host: "127.0.0.1", port, path: "/%2e%2e/site-secret/file" }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
  });

  let status = 0;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      status = await request();
      break;
    } catch (error) {
      if (server.exitCode !== null) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  assert.equal(status, 403);
});
