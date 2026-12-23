import type { Device } from "./device.ts";

export interface HardwareCheck {
  state: "unknown" | "quiet" | "warning";
  detail: string;
}

const unknown: HardwareCheck = { state: "unknown", detail: "No readable timestamped kernel log. Hardware check unavailable." };

/** A log sample is evidence of reported errors, never a diagnosis. Keep raw lines out of reports. */
export function kernelWarnings(text: string): HardwareCheck {
  let readable = false, memory = false;
  const errors = new Map<string, Set<string>>();
  for (const line of text.split("\n")) {
    const record = /^(?:<\d+>)?\[\s*(\d+\.\d+)\]\s*(.+)$/.exec(line);
    if (!record) continue;
    readable = true;
    const [, time, message] = record;
    if (/^EDAC MC\d+:\s+[1-9]\d* UE\b/.test(message)) memory = true;
    // A removable SD card can also be mmcblkN. Group partitions by disk without guessing its role.
    const io = /^(?:(?:blk_update_request|end_request): )?I\/O error, dev (mmcblk\d+)(?:p\d+)?, sector \d+\b/.exec(message);
    if (!io) continue;
    const times = errors.get(io[1]) ?? new Set<string>();
    times.add(time);
    errors.set(io[1], times);
  }
  if (!readable) return unknown;
  const findings = [];
  if (memory) findings.push("The memory controller reported an uncorrected error.");
  for (const [disk, times] of errors) {
    if (times.size >= 2) findings.push(`${disk} reported repeated I/O errors. This could be removable storage.`);
  }
  if (!findings.length) return { state: "quiet", detail: "No repeated MMC I/O errors or uncorrected EDAC errors in the sampled log." };
  return { state: "warning", detail: findings.join(" ") + " Consider postponing installation and reviewing the kernel log before proceeding." };
}

export async function checkHardware(dev: Pick<Device, "sh">): Promise<HardwareCheck> {
  try {
    const result = await dev.sh("dmesg 2>&1 | tail -n 2048");
    return result.code === 0 ? kernelWarnings(result.out) : unknown;
  } catch {
    return unknown;
  }
}

/** Run before reading the reviewed state. The prompt may stay open indefinitely. */
export async function withHardwareCheck(
  dev: Pick<Device, "sh">, ram: boolean, current: () => boolean, log: (line: string) => void,
  confirm: (message: string) => boolean | Promise<boolean>, proceed: () => Promise<void>,
): Promise<void> {
  const requireCurrent = () => {
    if (!current()) throw new Error("Goggles changed during the hardware check. Reconnect and try again.");
  };
  if (!ram) {
    const hardware = await checkHardware(dev);
    requireCurrent();
    log(hardware.detail);
    if (hardware.state === "warning") {
      const accepted = await confirm(`${hardware.detail}\n\nContinue with installation?`);
      requireCurrent();
      if (!accepted) throw new Error("Installation cancelled after the hardware warning.");
    }
  }
  requireCurrent();
  await proceed();
}
