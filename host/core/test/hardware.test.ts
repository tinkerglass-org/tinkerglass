import assert from "node:assert/strict";
import { test } from "node:test";
import { checkHardware, kernelWarnings, withHardwareCheck } from "../src/hardware.ts";

const io = (time: number, disk = "mmcblk0") =>
  `[  ${time}.000001] blk_update_request: I/O error, dev ${disk}, sector 42`;

test("MMC warnings need distinct timestamps on the same disk", () => {
  for (const sample of [io(1), io(1) + "\n" + io(1), io(1) + "\n" + io(2, "mmcblk1")])
    assert.equal(kernelWarnings(sample).state, "quiet");
  const result = kernelWarnings([io(1), io(2, "mmcblk0p15")].join("\n"));
  assert.equal(result.state, "warning");
  assert.match(result.detail, /mmcblk0.*removable/);
  assert.doesNotMatch(result.detail, /eMMC|sector/);
});

test("routine remounts, corrected errors and unrelated messages stay quiet", () => {
  const sample = [
    "[1.2] EXT4-fs (mmcblk0p15): re-mounted",
    "[2.2] EDAC MC0: 2 CE memory read error",
    "[3.1] EDAC MC0: 0 UE",
    "[4.3] app: EDAC MC0: 1 UE",
    "[5.2] I/O error, dev sda, sector 5",
  ];
  assert.equal(kernelWarnings(sample.join("\n")).state, "quiet");
});

test("uncorrected memory errors and MMC errors are both reported without raw data", () => {
  const sample = [io(1), io(2), "<3>[3.1] EDAC MC1: 1 UE on private-device"];
  const result = kernelWarnings(sample.join("\n"));
  assert.equal(result.state, "warning");
  assert.match(result.detail, /uncorrected.*mmcblk0/);
  assert.doesNotMatch(result.detail, /private-device/);
});

test("missing or unreadable logs never imply a clean sample", async () => {
  for (const out of ["", "dmesg: Permission denied", "unrecognized format"])
    assert.equal(kernelWarnings(out).state, "unknown");
  assert.equal((await checkHardware({ sh: async () => ({ out: io(1), code: 1 }) })).state, "unknown");
  assert.equal((await checkHardware({ sh: async () => { throw new Error("offline"); } })).state, "unknown");
});

test("the read-only check samples the recent kernel log once", async () => {
  const commands: string[] = [];
  const result = await checkHardware({ sh: async (cmd) => {
    commands.push(cmd);
    return { out: [io(1), io(2)].join("\n"), code: 0 };
  } });
  assert.deepEqual(commands, ["dmesg 2>&1 | tail -n 2048"]);
  assert.equal(result.state, "warning");
});

test("declining a warning stops both ending the RAM try and installing", async () => {
  const calls: string[] = [];
  const dev = { sh: async () => ({ out: io(1) + "\n" + io(2), code: 0 }) };
  const proceed = async () => { calls.push("leave-ram", "install"); };
  const run = (accept: boolean) => withHardwareCheck(dev, false, () => true, () => {}, () => accept, proceed);
  await assert.rejects(run(false), /cancelled/);
  assert.deepEqual(calls, []);
  await run(true);
  assert.deepEqual(calls, ["leave-ram", "install"]);
});

test("RAM tries skip the check and device replacement cancels a permanent install", async () => {
  let checks = 0, installs = 0, current = true;
  const dev = { sh: async () => { checks++; current = false; return { out: io(1), code: 0 }; } };
  const run = (ram: boolean) => withHardwareCheck(dev, ram, () => current, () => {},
    () => assert.fail("unexpected prompt"), async () => { installs++; });
  await run(true);
  assert.equal(checks, 0);
  await assert.rejects(run(false), /Goggles changed/);
  assert.equal(installs, 1);
});

test("a disconnect during confirmation takes precedence over either answer", async () => {
  const dev = { sh: async () => ({ out: io(1) + "\n" + io(2), code: 0 }) };
  for (const answer of [true, false]) {
    let current = true;
    await assert.rejects(withHardwareCheck(dev, false, () => current, () => {}, async () => {
      await Promise.resolve();
      current = false;
      return answer;
    }, async () => assert.fail("unexpected install")), /Reconnect/);
  }
});
