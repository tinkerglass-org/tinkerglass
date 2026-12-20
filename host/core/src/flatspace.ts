import type { Disk } from "./sysinfo.ts";

interface Payload { dest: string; data: Uint8Array; sha256: string; mode: string; actualMode?: string }

/** Peak extra file bytes during the flat install. Removed mods remain until the new UI starts. */
export function checkFlatSpace(
  files: readonly (Payload & { kind: "vendor" | "data" })[], previous: readonly Payload[],
  disks: readonly Disk[], logBytes: number, log: (message: string) => void,
): void {
  const old = new Map(previous.map((f) => [f.dest, f]));
  let growth = 0, vendorPeak = 0, stage = 0, data = 0;
  for (const f of files) {
    const prior = old.get(f.dest), size = f.data.length;
    const extra = Math.max(0, size - (prior?.data.length ?? 0));
    if (f.kind === "data") {
      data += extra;
      continue;
    }
    if (prior?.sha256 === f.sha256 && (prior.actualMode ?? prior.mode) === f.mode) continue;
    // One staged copy in /data and a temporary vendor file coexist with the old file.
    stage = Math.max(stage, size);
    vendorPeak = Math.max(vendorPeak, growth + size);
    growth += extra;
  }
  // Reserve one log rotation. Do not count on space freed by shrinking files.
  const required = { "/vendor": vendorPeak, "/data": data + stage + logBytes };
  for (const [mount, bytes] of Object.entries(required)) {
    if (!bytes) continue;
    const free = disks.find((d) => d.mount === mount)?.freeKb;
    if (free === undefined || !Number.isFinite(free)) {
      log(`warning: could not check free space on ${mount}`);
      continue;
    }
    const need = Math.ceil(bytes / 1024);
    if (free < need)
      throw new Error(`insufficient space on ${mount}: estimated ${need} KB needed, ${free} KB available. Free space and retry.`);
  }
}
