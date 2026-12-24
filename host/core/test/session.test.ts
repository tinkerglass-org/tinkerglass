// Session progress and boot start, as the CLI and the web app show them (pure parts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { bootOffText, bootStanzaProblem, bootStartNote, bootStartPause, bootStartSafe, bootStartState, bootStartText, failedStarts, lastBoot } from "../src/bootstart.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import { SessionMode } from "../src/gen/tinkerglass-control.ts";
import { bootUnconfirmed, enterUsbMode, uninstall, usbSwitchWanted } from "../src/install.ts";
import type { LinkGoggles } from "../src/goggles.ts";
import type { TgdStatus } from "../src/tgd.ts";
import { isRunning, sessionPhase, sessionView, settleLeft, waitHealthy } from "../src/session.ts";

/** "a=1 b=2" → { a: 1, b: 2 } */
const kv = (line: string | null | undefined) =>
  Object.fromEntries([...(line ?? "").matchAll(/([a-z_]+)=(-?\d+)/g)].map((m) => [m[1], Number(m[2])])) as Record<string, number>;

// run/session and run/health as tgd's files have them, in the hosts' shape
const st = (p: Partial<TgdStatus> & { info?: string | null; health?: string | null; running?: boolean }): TgdStatus => {
  const { info = null, health = null, running = true, ...rest } = p;
  const i = kv(info), h = kv(health), mode = /mode=(\w+)/.exec(info ?? "")?.[1];
  return {
    ok: true, tgd: "x", installed: true, other_versions: [], boot_start_installed: true, boot_trigger: true,
    armed: false, disabled: false, attempts: 0, attempts_max: 2, build: { current: "b1", installed: "b1" },
    last_boot: null, last_crash: null, stock_ui: "stopped", vendor_ro: true, ram: false, tree: null,
    usb: { enabled: true, active: false, restart: false }, battery: null,
    ...rest,
    session: {
      running,
      info: info ? {
        mode: mode === "boot" ? SessionMode.BOOT : mode === "start" ? SessionMode.START : SessionMode.UNSPECIFIED,
        tgdPid: i.tgd ?? 0, uiPid: i.ui ?? 0, startedMs: i.started ?? 0, healthy: i.healthy === 1,
        dir: /dir=(\S+)/.exec(info)?.[1] ?? "", tgdVersion: "",
      } : null,
      health: health ? { pid: h.pid ?? 0, loaded: h.loaded ?? 0, expected: h.expected ?? -1, frames: h.frames ?? -1, seconds: h.t ?? 0 } : null,
    },
  };
};

test("early running: every module loaded, frames drawn, and the report is this UI's", () => {
  const info = "mode=start tgd=1 ui=50 started=1000 healthy=0";
  assert.equal(isRunning(st({ info, health: "pid=50 loaded=3 expected=3 frames=40 t=10" })), true);
  assert.equal(isRunning(st({ info, health: "pid=50 loaded=2 expected=3 frames=40 t=10" })), false, "a module missing");
  assert.equal(isRunning(st({ info, health: "pid=50 loaded=3 expected=3 frames=0 t=10" })), false, "nothing drawn yet (screens off)");
  assert.equal(isRunning(st({ info, health: "pid=49 loaded=3 expected=3 frames=40 t=30" })), false, "the crashed UI's report");
  assert.equal(isRunning(st({ info, health: "pid=50 loaded=3 expected=3 frames=40 t=10", running: false })), false, "session gone");
  assert.equal(isRunning(st({ info: "mode=start tgd=1 ui=50 started=1000 healthy=1", health: "pid=50 loaded=3 expected=3 frames=0 t=30" })), true, "healthy counts, frames or not");
});

test("phases of a start", () => {
  assert.equal(sessionPhase(null), "ended");
  assert.equal(sessionPhase(st({})), "stopping");
  assert.equal(sessionPhase(st({ info: "ui=5 started=1 healthy=0" })), "starting");
  assert.equal(sessionPhase(st({ info: "ui=5 started=1 healthy=0", health: "pid=5 loaded=1 expected=1 frames=3 t=10" })), "running");
  assert.equal(sessionPhase(st({ info: "ui=5 started=1 healthy=1" })), "healthy");
  assert.equal(sessionView(st({ info: "ui=5 started=77 healthy=0" })).started, 77);
});

test("the settle wait tgd logs, as time left", () => {
  const log = [
    "2026-11-23T10:00:00.000Z I tgd[9] start: starting dji_glasses with 3 module(s)",
    "2026-11-23T10:00:00.100Z I tgd[9] the stock UI started 2000 ms ago; waiting 13000 ms before stopping it",
  ].join("\n");
  const t = Date.parse("2026-11-23T10:00:05.100Z");
  assert.equal(settleLeft(log, t), 8000);
  assert.equal(settleLeft(log, t + 60_000), 0);
  assert.equal(settleLeft(log.split("\n")[0], t), null, "no wait logged");
  // a wait from an earlier start doesn't count
  assert.equal(settleLeft(`${log}\n2026-11-23T10:01:00.000Z I tgd[10] start: starting dji_glasses with 3 module(s)`, t), null);
});

test("boot start note: one text for tg and the app, numbers from the contract", () => {
  const n = bootStartNote();
  assert.match(n.untilOn.items[0], new RegExp(`run ${device.limits.health_check_s} s without`));
  assert.match(n.untilOn.items[0], /^two starts/);
  assert.match(n.untilOn.title, /here$/);
  const text = bootStartText("with tg boot on");
  for (const s of [...n.oneBoot.items, n.untilOn.items[1], n.untilOn.items[2]]) assert.ok(text.includes(s), s);
  assert.match(text, /with tg boot on/);
});

test("boot start state: off, on, paused (ladder, firmware update, wiped hook), unavailable", () => {
  assert.equal(bootStartState(st({}), true), "off");
  assert.equal(bootStartState(st({ armed: true }), true), "on");
  assert.equal(bootStartState(st({}), false), "unavailable");
  // armed by hand where the firmware entry offers none (the O4's opt-in): its state, so it can go off
  assert.equal(bootStartState(st({ armed: true }), false), "on");
  assert.equal(bootStartState(st({ armed: true, attempts: 2 }), true), "paused");
  assert.match(bootStartPause(st({ armed: true, attempts: 2 }))!, /two starts/);
  assert.equal(bootStartState(st({ armed: true, build: { current: "b2", installed: "b1" } }), true), "paused");
  assert.equal(bootStartState(st({ armed: true, boot_trigger: false }), true), "paused");
  assert.match(String(bootStartPause(st({ armed: true, boot_trigger: false }), "/vendor/etc/init/init.e3t.usb.rc")), /init\.e3t\.usb\.rc is missing or has no stanza that runs tgd boot .*openO4/);
  // an unreadable stanza file (boot_trigger absent) does not stop init from running it: no pause
  assert.equal(bootStartState(st({ armed: true, boot_trigger: null }), true), "on");
  assert.equal(bootStartState(st({ armed: true, tree: "/data/tinkerglass/run has mode 755, not 775" }), true), "on");
});

test("the O4's boot stanza problem: missing or without the stanza, unreadable, or none", () => {
  const path = "/vendor/etc/init/init.e3t.usb.rc";
  assert.match(String(bootStanzaProblem(st({ boot_trigger: false }), path)), /is missing or has no stanza that runs tgd boot/);
  assert.match(String(bootStanzaProblem(st({ boot_trigger: null }), path)), /cannot be read in the session domain/);
  assert.equal(bootStanzaProblem(st({ boot_trigger: true }), path), null);
  assert.equal(bootStanzaProblem(st({ boot_trigger: false }), null), null, "the Goggles 3 have no stanza");
  assert.equal(bootStanzaProblem(null, path), null);
});

test("boot start state: the safe band between on and paused (the O4: safe at 3, pause at 5)", () => {
  const o4 = firmwareInfo("01.00.0400", "za530");
  const at = (attempts: number, info: string | null = null) => st({ armed: true, attempts, attempts_max: o4.bootAttemptsMax, info });
  assert.deepEqual([0, 2, 3, 4, 5].map((n) => bootStartState(at(n), o4.bootStart, o4.bootAttemptsSafe)), ["on", "on", "safe", "safe", "paused"]);
  assert.match(bootStartSafe(at(3), o4.bootAttemptsSafe)!, /three starts .* held back/);
  assert.equal(bootStartSafe(at(5), o4.bootAttemptsSafe), null, "at the max it pauses instead");
  // the boot in flight is not one of them (tgd gives the attempt back when it is healthy)
  assert.equal(bootStartState(at(3, "mode=boot tgd=1 ui=0 started=1000 healthy=0"), o4.bootStart, o4.bootAttemptsSafe), "on");
  // no safe band (safe equals max): never safe mode
  const g3 = firmwareInfo("01.00.1600", "zv902");
  assert.equal(bootStartSafe(st({ armed: true, attempts: 1 }), g3.bootAttemptsSafe), null);
  assert.equal(bootStartNote("here", g3).safe, null);
  assert.match(bootStartNote("here", o4).safe!, /three starts/);
  assert.match(bootStartText("with tg boot on", o4), /five starts in a row failed/);
  assert.equal(lastBoot(st({ last_boot: "2026-12-21T08:00:00.000Z safe mode: mod services off after repeated unhealthy starts" }))!.tone, "warn");
});

test("boot start note: the Goggles' wording stays, the O4's names BIND and no stock menu, BACK or /cache", () => {
  const goggles = {
    what: "The mods start by themselves at every normal power-on, about 20 s in, after the stock menu.",
    oneBoot: ["you tap BACK repeatedly in the first ~25 s after power-on", "the goggles start in charging mode (switched off on USB)", "DJI is about to test a firmware update"],
    untilOn: ["DJI updated the goggles' firmware", "DJI cleared the goggles' cache"],
  };
  for (const fw of [undefined, firmwareInfo("01.00.1600", "zv902"), firmwareInfo("01.00.0900", "zv300")]) {
    const n = bootStartNote("here", fw);
    assert.equal(n.what, goggles.what);
    assert.deepEqual(n.oneBoot.items, goggles.oneBoot);
    assert.deepEqual(n.untilOn.items.slice(1), goggles.untilOn);
  }
  const o4 = firmwareInfo("01.00.0400", "za530");
  assert.equal(o4.bypassKey, true, "BIND is read by its events during the bypass window (contract bypass_key_read)");
  assert.deepEqual(o4.bypassKeyTap, { label: "BIND", fromS: 10, toS: 20 });
  const n = bootStartNote("here", o4), text = bootStartText("with tg boot on", o4);
  assert.equal(n.what, "The mods start by themselves at every normal power-on.");
  assert.deepEqual(n.oneBoot.items, ["you tap BIND repeatedly from about 10 to 20 s after power-on", "the unit boots from USB power only (charger mode)"]);
  // the label and the times are the contract's
  const other = bootStartNote("here", { ...o4, bypassKeyTap: { label: "PAIR", fromS: 5, toS: 9 } });
  assert.equal(other.oneBoot.items[0], "you tap PAIR repeatedly from about 5 to 9 s after power-on");
  // a platform whose key read is not seen working is not told to use it
  assert.deepEqual(bootStartNote("here", { ...o4, bypassKey: false }).oneBoot.items, ["the unit boots from USB power only (charger mode)"]);
  assert.deepEqual(n.untilOn.items.slice(1), ["DJI updated the unit's firmware", `the init stanza that runs tgd boot (${o4.bootStanza}) is gone`]);
  assert.doesNotMatch(text, /BACK|goggles|stock menu|cache|firmware update/);
  // the pause and the last boot say the same
  const moved = st({ armed: true, build: { current: "b2", installed: "b1" } });
  assert.equal(bootStartPause(moved), "the goggles' firmware changed since the install");
  assert.equal(bootStartPause(moved, o4.bootStanza, o4.headless), "the unit's firmware changed since the install");
  assert.equal(lastBoot(st({ last_boot: "bypassed: BACK at power-on" }))!.text, "Skipped: BACK at power-on");
  assert.equal(lastBoot(st({ last_boot: "bypassed: button at power-on" }))!.text, "Skipped: a button pressed during boot");
  assert.equal(bootOffText(firmwareInfo("01.00.1600", "zv902").bootStanza), "boot start off (the trigger is removed)");
  assert.equal(bootOffText(o4.bootStanza), `boot start off (disarmed; the stanza in ${o4.bootStanza} stays and starts nothing)`);
});

test("the boot start in flight has not failed yet", () => {
  const boot = "mode=boot tgd=1 ui=50 started=1000 healthy=0";
  // tgd counts the boot start when it starts and gives it back at the health check
  assert.equal(failedStarts(st({ armed: true, attempts: 1, info: boot })), 0);
  assert.equal(bootStartState(st({ armed: true, attempts: 1, info: boot }), true), "on");
  // even the last attempt before the ladder pauses may still pass
  assert.equal(failedStarts(st({ armed: true, attempts: 2, info: boot })), 1);
  assert.equal(bootStartPause(st({ armed: true, attempts: 2, info: boot })), null);
  // a manual start counts no attempt: the raised counter is real
  const start = "mode=start tgd=1 ui=50 started=1000 healthy=0";
  assert.equal(failedStarts(st({ armed: true, attempts: 1, info: start })), 1);
  assert.equal(bootStartState(st({ armed: true, attempts: 2, info: start }), true), "paused");
  // no session at all: what is counted failed, failed
  assert.equal(failedStarts(st({ armed: true, attempts: 1, running: false })), 1);
  // a healthy boot session has given its attempt back; never below zero
  assert.equal(failedStarts(st({ armed: true, attempts: 0, info: "mode=boot tgd=1 ui=50 started=1000 healthy=1" })), 0);
});

test("last boot, readable", () => {
  const lb = lastBoot(st({ last_boot: "2026-11-23T08:00:00.000Z ok" }))!;
  assert.equal(lb.tone, "ok");
  assert.equal(lb.at?.toISOString(), "2026-11-23T08:00:00.000Z");
  assert.equal(lastBoot(st({ last_boot: "2026-11-23T08:00:00.000Z bypassed: BACK at power-on" }))!.tone, "idle");
  assert.equal(lastBoot(st({ last_boot: "2026-11-23T08:00:00.000Z failed: crash loop, retrying on the next boot" }))!.tone, "bad");
  assert.equal(lastBoot(st({ last_boot: "2026-11-23T08:00:00.000Z skipped: SELinux switch failed" }))!.text, "Skipped: SELinux switch failed");
  assert.equal(lastBoot(st({ last_boot: "2026-11-23T08:00:00.000Z failed: crash loop" }))!.text, "Failed: crash loop");
  assert.equal(lastBoot(st({ last_boot: "failed without a colon" }))!.text, "Failed without a colon");
  assert.equal(lastBoot(st({ last_boot: "skipped: firmware build changed" }))!.text, "Skipped: the firmware changed");
  assert.equal(lastBoot(st({ last_boot: "failed: boot start paused" }))!.text, "Failed, boot start paused");
  assert.equal(lastBoot(st({ last_boot: "2026-11-23T08:00:00.000Z paused: earlier starts never became healthy" }))!.tone, "bad");
  assert.equal(lastBoot(st({})), null);
});

test("USB switch: wanted in DJI's mode over ADB, not while an older boot.rc waits for a restart", () => {
  const adb = { via: "adb" } as LinkGoggles, usb = { via: "usb" } as LinkGoggles;
  assert.equal(usbSwitchWanted(adb, st({ usb: { enabled: true, active: false, restart: false } })), true);
  assert.equal(usbSwitchWanted(adb, st({ usb: { enabled: true, active: false, restart: true } })), false);
  assert.equal(usbSwitchWanted(adb, st({ usb: { enabled: true, active: true, restart: false } })), false);
  assert.equal(usbSwitchWanted(adb, st({ usb: { enabled: false, active: false, restart: false } })), false);
  assert.equal(usbSwitchWanted(usb, st({ usb: { enabled: true, active: false, restart: false } })), false, "only over ADB");
});

test("USB switch: a link that goes with the switch request is relinked, a refusal keeps it", async () => {
  // fake goggles: what enterUsbMode uses of them
  const goggles = (usb: () => Promise<unknown>, lost: Error | null = null) => {
    const link = { lost, usb, close: async () => {} };
    return { via: "adb", link, status: async () => st({ running: false }) } as unknown as LinkGoggles;
  };
  const gone = new Error("the control link is gone: socket closed");
  const old = goggles(async () => { throw gone; }, gone);
  const fresh = goggles(async () => ({ enabled: true, active: true, config: "tinkerglass", switching: false, message: "" }));
  const lines: string[] = [];
  let relinked = 0;
  const g = await enterUsbMode(old, { log: (s) => lines.push(s), reconnect: async () => { relinked++; return fresh; } });
  assert.equal(g, fresh, "carries on over the new link");
  assert.equal(relinked, 1);
  assert.ok(lines.includes("in the tinkerglass USB mode"), lines.join("\n"));

  const refused = goggles(async () => { throw new Error("USB mode: tgd refused"); });
  assert.equal(await enterUsbMode(refused, { log: () => {}, reconnect: async () => { throw new Error("no relink expected"); } }), refused);
});

test("a stop this host sent over the USB link reconnects as ended (ADB at once)", async () => {
  const link = { lost: null as Error | null, close: async () => {},
    stop: async () => { link.lost = new Error("gone"); return { ending: true }; },
    uninstall: async () => { throw new Error("uninstall over the old link"); } };
  const usb = { via: "usb", link, status: async () => st({ running: true }) } as unknown as LinkGoggles;
  const adb = { via: "adb", status: async () => st({ running: false }),
    link: { lost: null, uninstall: async () => ({ message: "uninstalled", uninstalled: { left: 0 } }) } } as unknown as LinkGoggles;
  const asked: unknown[] = [];
  await uninstall(usb, false, { log: () => {}, reconnect: async (o) => { asked.push(o); return adb; } });
  assert.deepEqual(asked, [{ ended: true }]);
});

/** An uninstall over the USB link that stops the session first; after the reconnect the status
 *  answers in turn from `after`. */
async function stopThenUninstall(after: (TgdStatus | null)[]) {
  const link = { lost: null as Error | null, close: async () => {},
    stop: async () => { link.lost = new Error("gone"); return { ending: true }; } };
  const usb = { via: "usb", link, status: async () => st({ running: true }) } as unknown as LinkGoggles;
  let asked = 0;
  const adb = { via: "adb", status: async () => after[Math.min(asked++, after.length - 1)],
    link: { lost: null, uninstall: async () => ({ message: "uninstalled", uninstalled: { left: 0 } }) } } as unknown as LinkGoggles;
  await uninstall(usb, false, { log: () => {}, reconnect: async () => adb });
  return asked;
}

test("a stop over the USB link: no status after the reconnect fails, not a stop", async () => {
  await assert.rejects(stopThenUninstall([null]), /the stop could not be confirmed/);
});

test("a stop over the USB link: a session still reporting running a moment is waited for", async () => {
  const asked = await stopThenUninstall([st({ running: true }), st({ running: true }), st({ running: false })]);
  assert.ok(asked >= 3);
});

test("the boot setting after a settle: confirmed only by a status that shows it", () => {
  assert.match(bootUnconfirmed(null, false)!, /unknown: no status/);
  assert.match(bootUnconfirmed(null, true)!, /unknown: no status/);
  assert.equal(bootUnconfirmed(st({ armed: false }), false), null);
  assert.equal(bootUnconfirmed(st({ armed: true }), true), null);
  assert.match(bootUnconfirmed(st({ armed: false }), true)!, /boot start off/);
  assert.match(bootUnconfirmed(st({ armed: true }), false)!, /boot start armed/);
});

test("a lost link without a way to reconnect ends the health wait at once", async () => {
  const g = { link: { lost: true, status: () => Promise.reject(new Error("the control link is gone")) } } as unknown as LinkGoggles;
  const t0 = Date.now();
  assert.equal(await waitHealthy(g, { log: () => {}, timeoutMs: 10_000 }), null);
  assert.ok(Date.now() - t0 < 1000);
});
