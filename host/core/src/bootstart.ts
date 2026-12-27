// Boot start as people see it: what it does, when it turns itself off, and its state, in
// one place for `tg boot`/`tg status` and the web app. The behaviour is tgd's (session.c, boot.c;
// docs/safety.md); the numbers come from the contract.
import { device, type FirmwareInfo } from "./contract.ts";
import { SessionMode } from "./gen/tinkerglass-control.ts";
import type { TgdStatus } from "./tgd.ts";

const count = (n: number) => ["no", "one", "two", "three", "four", "five"][n] ?? String(n);

/** The contract facts the note depends on: thresholds (the O4's safe mode), whether there is a
 *  stock UI, the boot trigger, whether the bypass key is offered and how it is worded. Without
 *  them, the Goggles'. */
export type BootStartFacts = Partial<Pick<FirmwareInfo, "bootAttemptsSafe" | "bootAttemptsMax" | "headless" | "bootStanza" | "bypassKey" | "bypassKeyTap">>;

/** The rules, in plain words. `again` names how to switch it on again ("here", "tg boot on");
 *  `fw` gives these goggles' own facts. A headless unit has no stock menu and boots from a stanza
 *  (no /cache trigger, so no DJI update test or cache wipe applies); a unit whose bypass-key read
 *  is not seen working is not told to use it, and one with its own key is told its label and when
 *  to tap it (contract bypass_key_tap). */
export function bootStartNote(again = "here", fw?: BootStartFacts) {
  const max = fw?.bootAttemptsMax ?? device.limits.boot_attempts_max, safe = fw?.bootAttemptsSafe ?? max;
  const headless = fw?.headless === true, stanza = !!fw?.bootStanza;
  const unit = headless ? "the unit's" : "the goggles'";
  return {
    safe: safe < max
      ? `After ${count(safe)} starts in a row that failed, the next ones run in safe mode: the core processes, but not the mods' own programs, until a start runs cleanly.`
      : null,
    what: headless
      ? "The mods start by themselves at every normal power-on."
      : "The mods start by themselves at every normal power-on, about 20 s in, after the stock menu.",
    oneBoot: {
      title: "Skipped for one boot only",
      items: [
        ...(fw?.bypassKey === false ? [] : [bypassTap(fw?.bypassKeyTap)]),
        headless ? "the unit boots from USB power only (charger mode)" : "the goggles start in charging mode (switched off on USB)",
        ...(stanza ? [] : ["DJI is about to test a firmware update"]),
      ],
    },
    untilOn: {
      title: `Turned off until you switch it on again ${again}`,
      items: [
        `${count(max)} starts in a row failed to run ${device.limits.health_check_s} s without trouble (a crash, a hang, or a power cut or switch-off in that time)`,
        `DJI updated ${unit} firmware`,
        stanza ? `the init stanza that runs tgd boot (${fw!.bootStanza}) is gone` : "DJI cleared the goggles' cache",
      ],
    },
  };
}

/** How to skip one boot with the bypass key: the platform's key and when to tap it, else the
 *  Goggles' BACK. */
function bypassTap(tap?: FirmwareInfo["bypassKeyTap"]): string {
  return tap
    ? `you tap ${tap.label} repeatedly from about ${tap.fromS} to ${tap.toS} s after power-on`
    : "you tap BACK repeatedly in the first ~25 s after power-on";
}

/** What `tg boot off` did: on a stanza platform the stanza stays (a /vendor file) and the armed
 *  flag alone is cleared, elsewhere the trigger goes. */
export function bootOffText(bootStanza?: string | null): string {
  return `boot start off (${bootStanza ? `disarmed; the stanza in ${bootStanza} stays and starts nothing` : "the trigger is removed"})`;
}

/** The note as text lines (the CLI). */
export function bootStartText(again: string, fw?: BootStartFacts): string {
  const n = bootStartNote(again, fw);
  return [n.what, `${n.oneBoot.title}: ${n.oneBoot.items.join("; ")}.`, ...(n.safe ? [n.safe] : []), `${n.untilOn.title}: ${n.untilOn.items.join("; ")}.`].join("\n");
}

export type BootStartState =
  | "unavailable"   // this firmware has no known boot trigger
  | "off"
  | "on"
  | "safe"          // armed, and the next boot runs safe mode (the mods' programs held back)
  | "paused";       // armed, but tgd turned it off until it is armed again

/** The starts that stay counted as failed. tgd counts a boot start as an attempt from the moment
 *  it starts and gives it back at the health check, so the boot session still running is not one. */
export function failedStarts(s: TgdStatus | null): number {
  if (!s) return 0;
  const boot = s.session.running && s.session.info?.mode === SessionMode.BOOT;
  return Math.max(0, s.attempts - (boot ? 1 : 0));
}

/** What is wrong with a stanza platform's boot stanza (contract `bootStanza`, a stock init file
 *  openO4 appends to), as tgd reports it: missing or without the stanza that runs tgd boot
 *  (boot_trigger false), or not readable in the session domain (boot_trigger absent, which a
 *  SELinux denial causes); null when it is in place, and on every other platform. */
export function bootStanzaProblem(s: TgdStatus | null, bootStanza?: string | null): string | null {
  if (!bootStanza || !s || s.boot_trigger === true) return null;
  return s.boot_trigger === false
    ? `${bootStanza} is missing or has no stanza that runs tgd boot (the stanza comes from openO4)`
    : `${bootStanza} cannot be read in the session domain, so its boot stanza cannot be checked (tgd logs the error)`;
}

/** Why an armed boot start does nothing until it is switched on again; null when it will run.
 *  `bootStanza`: the platform's contract boot_stanza, whose file is its boot trigger; `headless`:
 *  an air unit, not goggles. */
export function bootStartPause(s: TgdStatus | null, bootStanza?: string | null, headless = false): string | null {
  if (!s?.armed) return null;
  const failed = failedStarts(s);
  if (failed >= s.attempts_max)
    return `${count(failed)} starts in a row didn't run ${device.limits.health_check_s} s without trouble`;
  if (s.build.installed && s.build.current !== s.build.installed) return `${headless ? "the unit's" : "the goggles'"} firmware changed since the install`;
  if (s.boot_trigger === false)
    return bootStanzaProblem(s, bootStanza) ?? "the boot trigger is missing (DJI cleared the cache or updated the goggles)";
  return null;
}

/** Why an armed boot start runs safe mode on the next boot; null when it runs in full or not at
 *  all. `safeAt`: these goggles' bootAttemptsSafe (none below the pause: never safe mode). */
export function bootStartSafe(s: TgdStatus | null, safeAt?: number): string | null {
  if (!s?.armed || safeAt === undefined || safeAt >= s.attempts_max) return null;
  const failed = failedStarts(s);
  if (failed < safeAt || failed >= s.attempts_max) return null;
  return `${count(failed)} starts in a row didn't run ${device.limits.health_check_s} s without trouble, so the mods' programs are held back`;
}

/** A unit armed by hand where the firmware entry offers no boot start (the O4's opt-in) still
 *  shows its state, so it can be turned off. */
export function bootStartState(s: TgdStatus | null, firmwareHasTrigger: boolean, safeAt?: number): BootStartState {
  if (!s?.armed) return firmwareHasTrigger ? "off" : "unavailable";
  if (bootStartPause(s)) return "paused";
  return bootStartSafe(s, safeAt) ? "safe" : "on";
}

/** status.last_boot ("<ISO time> <what>") as { at, text, tone } for display. */
export function lastBoot(s: TgdStatus | null): { at: Date | null; text: string; tone: "ok" | "warn" | "bad" | "idle" } | null {
  const raw = s?.last_boot?.trim();
  if (!raw) return null;
  const m = /^(\d{4}-\d\d-\d\dT\S+)\s+(.*)$/.exec(raw);
  const at = m ? new Date(m[1]) : null, what = m ? m[2] : raw;
  const map: [RegExp, string, "ok" | "warn" | "bad" | "idle"][] = [
    [/^ok\b/, "Started fine", "ok"],
    [/^safe mode/, "Safe mode: the mods' programs held back", "warn"],
    [/^bypassed: BACK/, "Skipped: BACK at power-on", "idle"],
    [/^bypassed/, "Skipped: a button pressed during boot", "idle"],
    [/^skipped: firmware build changed/, "Skipped: the firmware changed", "warn"],
    [/^skipped: /, "S" + what.slice(1), "idle"],
    [/^paused/, "Paused after starts that went wrong", "bad"],
    [/^failed: boot start paused/, "Failed, boot start paused", "bad"],
    [/^failed/, "F" + what.slice(1), "bad"],
  ];
  for (const [re, text, tone] of map) if (re.test(what)) return { at: at && !Number.isNaN(at.getTime()) ? at : null, text, tone };
  return { at, text: what, tone: "idle" };
}
