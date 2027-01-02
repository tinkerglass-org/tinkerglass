// SPDX-License-Identifier: AGPL-3.0-or-later
// Inspection only. This script cannot certify storage, the app or the display.
import { spawnSync } from "node:child_process";
import firmware from "../contract/firmware.json" with { type: "json" };
import device from "../contract/device.json" with { type: "json" };

const transport = process.env.TG_G2_TRANSPORT;
const { product, platform } = firmware.g2;
function read(cmd) {
  const p = spawnSync(process.env.ADB || "adb", ["-t", transport, "shell", cmd], {
    encoding: "utf8", timeout: 3000, maxBuffer: 4096,
  });
  if (p.error || p.status !== 0) return null;
  return p.stdout.replaceAll("\r\n", "\n").trim();
}
function identify() {
  if (read("getprop ro.product.device") !== product) return null;
  const build = read("getprop ro.dji.build.version");
  const known = Object.values(firmware.platforms[platform].firmware)
    .some(f => f.status === "supported" && f.build === build && f.boot_start === false);
  return known ? build : null;
}
function check() {
  if (!/^[1-9][0-9]*$/.test(transport ?? "")) return { ok: false, error: "Missing USB transport" };
  const build = identify();
  if (!build) return { ok: false, error: "Unverified G2 model or build" };
  const reply = read("getenforce 2>&1; echo __tg_rc=$?");
  const homeRunning = read("getprop init.svc." + device.init.ui_service) === "running";
  if (identify() !== build) return { ok: false, error: "G2 identity or build changed" };
  const mode = reply === "Permissive\n__tg_rc=0" ? "permissive"
    : reply === "Enforcing\n__tg_rc=0" ? "enforcing" : "unreadable";
  const query = mode !== "unreadable" ? "ok"
    : !/\n__tg_rc=\d{1,3}$/.test(reply ?? "") ? "incomplete"
    : /permission denied/i.test(reply) ? "denied" : "invalid";
  return { ok: mode === "permissive" && homeRunning, build, mode, query, homeRunning };
}
const result = check();
console.log(JSON.stringify({ ...result, readOnly: true, scope: "Shell and DJI Home only" }));
process.exitCode = result.ok ? 0 : 1;
