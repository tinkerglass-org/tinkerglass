// Values that depend on the goggles model hold for their own model only (docs/safety.md, I13).
import assert from "node:assert/strict";
import { test } from "node:test";
import { firmware, firmwareInfo, modelFromDuml, modelFromProduct, supportedText } from "../src/contract.ts";
import { devmemScript, stayedEnforcing } from "../src/selinux.ts";

test("models are recognized by ro.product.device and by the DUML device id, as read from the goggles", () => {
  assert.equal(modelFromProduct("e3t_zv902"), "g3");
  assert.equal(modelFromProduct("e3t_zv902\n"), "g3");
  assert.equal(modelFromProduct("e3t_zv300"), "n3");
  assert.equal(modelFromProduct("e3t_zv999"), null);
  assert.equal(modelFromProduct(""), null);
  assert.equal(modelFromDuml("zv902"), "g3");
  assert.equal(modelFromDuml("zv300"), null, "no DUML device id is verified on N3 yet");
  assert.equal(modelFromDuml("wm170"), null);
  assert.equal(modelFromDuml(undefined), null);
});

test("Goggles 3 keeps every value it had before models", () => {
  const fw = firmwareInfo("g3", "01.00.1600");
  assert.equal(fw.status, "supported");
  assert.equal(fw.latest, "01.00.1600");
  assert.equal(fw.adbCmdId, 100);
  assert.deepEqual(fw.scanCmdIds, [100, 101, 102, 99, 103, 96, 97, 98, 104, 105, 106, 107, 108, 109, 110, 111]);
  assert.deepEqual(fw.selinuxState, ["0x17b6648", "0x17e6888"]);
  assert.equal(fw.selinuxEnforceOffset, 1);
  assert.deepEqual(fw.selinuxSignature, ["0x01000100", "0x01000000"]);
  assert.equal(fw.bootStart, true);
  assert.equal(supportedText(fw), "only 01.00.1600 is supported");
  assert.equal(stayedEnforcing(fw),
    "SELinux stays enforcing: firmware 01.00.1600 has no known selinux_state address; status, logs and the shell work, installing and starting the mods don't");
});

test("N3: a skeleton with nothing to write or send, and its 01.00.0900 is not the Goggles 3 one", () => {
  const fw = firmwareInfo("n3", "01.00.0900");
  assert.equal(fw.status, "untested");
  assert.equal(fw.modelName, "DJI Goggles N3");
  assert.equal(fw.latest, null);
  assert.equal(fw.adbCmdId, null);
  assert.deepEqual(fw.scanCmdIds, [], "no scan: DJI's factory test event uses DUML ids 96-101 on N3");
  assert.deepEqual(fw.selinuxState, []);
  assert.equal(fw.bootStart, false);
  assert.match(fw.bootStartNote!, /N3/);
  assert.notEqual(firmwareInfo("g3", "01.00.0900").bootStartNote, fw.bootStartNote);
  assert.throws(() => devmemScript(fw), /no selinux_state address is verified on DJI Goggles N3/);
  assert.equal(supportedText(fw), "no firmware of DJI Goggles N3 is supported yet");
});

test("an unknown model gets no value at all, whatever its firmware version", () => {
  for (const v of ["01.00.1600", "01.00.0900", null]) {
    const fw = firmwareInfo(null, v, "e3t_zv999");
    assert.equal(fw.status, "unknown");
    assert.equal(fw.adbCmdId, null);
    assert.deepEqual(fw.scanCmdIds, []);
    assert.deepEqual(fw.selinuxState, []);
    assert.deepEqual(fw.selinuxSignature, []);
    assert.equal(fw.bootStart, false);
    assert.equal(fw.latest, null);
    assert.throws(() => devmemScript(fw));
    assert.match(stayedEnforcing(fw), /these goggles \(e3t_zv999\) are not a known model/);
  }
});

test("contract: every model names itself, and addresses come with signatures", () => {
  const seen = new Set<string>();
  for (const [id, m] of Object.entries(firmware.models) as [string, { product_device: string; duml_device_id: string | null; selinux_state: string[]; selinux_signature: string[]; adb_cmd_id: number | null; scan_cmd_ids: number[] }][]) {
    assert.ok(m.product_device && !seen.has(m.product_device), `${id}: a product device of its own`);
    seen.add(m.product_device);
    if (m.duml_device_id) { assert.ok(!seen.has(m.duml_device_id), `${id}: a DUML device id of its own`); seen.add(m.duml_device_id); }
    if (m.selinux_state.length) assert.ok(m.selinux_signature.length, `${id}: addresses without a signature`);
    if (m.adb_cmd_id === null) assert.deepEqual(m.scan_cmd_ids, [], `${id}: a scan without a known command`);
  }
});
