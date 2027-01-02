// Buttons, from the host: evdev events written with toybox `sendevent` into the
// same input devices the hardware buttons use (contract `keys`). For UI work by
// hand (web remote) and by agents (`tg dev key`).
import { device, g2Root } from "./contract.ts";
import { shOk, type Device } from "./device.ts";

export type KeyName = keyof typeof device.keys;
export const KEYS = Object.keys(device.keys) as KeyName[];

export const isKey = (s: string): s is KeyName => (KEYS as string[]).includes(s);

export type KeyPlatform = "zv902" | "zv900";
/** Buttons are Linux keys on Goggles 3; Goggles 2 has a back button and a touchpad. */
export const keyPlatform = (dev?: { firmware?: { platform?: string } }): KeyPlatform =>
  dev?.firmware?.platform === g2Root.platform ? "zv900" : "zv902";

/** Shell line for one key: tap (down, hold, up), down or up. Each change is followed by SYN_REPORT.
 *  On Goggles 2 the touchpad (cyttsp5_mt, ABS_MT type B) gets the matching tap/swipe; BACK is a
 *  two-finger tap (or the back button for key down/up). */
export function keyScript(name: KeyName, action: "tap" | "down" | "up" = "tap", holdMs: number = device.key_hold_ms,
                          platform: KeyPlatform = "zv902"): string {
  if (platform === "zv900") {
    const t = device.keys_g2.touch;
    // Refuse missing or ambiguous touchpads. Numeric event IDs vary with boot order.
    const select = `tg_pad=; tg_count=0; for tg_dev in ${t.sys_dir}/event[0-9]*; do ` +
      `[ -r "$tg_dev/device/name" ] || continue; read -r tg_name < "$tg_dev/device/name"; ` +
      `[ "$tg_name" = "${t.name}" ] || continue; tg_pad=${device.paths.input_dir}/\${tg_dev##*/}; ` +
      `tg_count=$((tg_count+1)); done; [ "$tg_count" = 1 ]`;
    const node = '"$tg_pad"';
    const ABS = 3, SLOT = 47, X = 53, Y = 54, TRACKING = 57;
    const ev = (type: number, code: number, value: number) => `sendevent ${node} ${type} ${code} ${value}`;
    const syn = () => ev(0, 0, 0);
    const c = Math.round(t.max / 2), delta = Math.max(200, Math.round(t.max * 0.35));
    const hold = Math.max(0.04, holdMs / 1000).toFixed(2);
    const slotDown = (slot: number, id: number, x: number, y: number) =>
      `${ev(ABS, SLOT, slot)} && ${ev(ABS, TRACKING, id)} && ${ev(ABS, X, x)} && ${ev(ABS, Y, y)} && ${syn()}`;
    const slotUp = (slot: number) => `${ev(ABS, SLOT, slot)} && ${ev(ABS, TRACKING, -1)} && ${syn()}`;
    // The kernel drops an absolute position equal to the slot's last value; reset the slot to the
    // corner while no finger is down so the initial contact and the move are always delivered.
    const prime = (slot: number) => `${ev(ABS, SLOT, slot)} && ${ev(ABS, X, 0)} && ${ev(ABS, Y, 0)} && ${syn()}`;
    const withPad = (command: string) => `( ${select} && ${command} )`;
    if (action === "down") return withPad(`${prime(0)} && ${slotDown(0, 1, c, c)}`);
    if (action === "up") return withPad(slotUp(0));
    if (name === "BACK") {
      const down = `${ev(ABS, SLOT, 0)} && ${ev(ABS, TRACKING, 1)} && ${ev(ABS, X, c - 80)} && ${ev(ABS, Y, c)} && ` +
        `${ev(ABS, SLOT, 1)} && ${ev(ABS, TRACKING, 2)} && ${ev(ABS, X, c + 80)} && ${ev(ABS, Y, c)} && ${syn()}`;
      const up = `${ev(ABS, SLOT, 0)} && ${ev(ABS, TRACKING, -1)} && ${ev(ABS, SLOT, 1)} && ${ev(ABS, TRACKING, -1)} && ${syn()}`;
      return withPad(`${prime(0)} && ${prime(1)} && ${down} && sleep ${hold} && ${up}`);
    }
    if (name === "OK") return withPad(`${prime(0)} && ${slotDown(0, 1, c, c)} && sleep ${hold} && ${slotUp(0)}`);
    const dx = name === "LEFT" ? -delta : name === "RIGHT" ? delta : 0;
    const dy = name === "UP" ? -delta : name === "DOWN" ? delta : 0;
    const axis = dx ? X : Y, to = Math.max(0, Math.min(t.max, c + (dx || dy)));
    // One move: each sendevent is a shell process, and the gesture must finish within the
    // contract's swipe time (which also bounds a slow finger).
    const move = `${ev(ABS, axis, to)} && ${syn()}`;
    return withPad(`${prime(0)} && ${slotDown(0, 1, c, c)} && sleep 0.02 && ${move} && sleep 0.02 && ${slotUp(0)}`);
  }
  const k = device.keys[name];
  const node = `${device.paths.input_dir}/${k.dev}`;
  const ev = (v: number) => `sendevent ${node} ${k.type} ${k.code} ${v} && sendevent ${node} 0 0 0`;
  if (action === "down") return ev(1);
  if (action === "up") return ev(0);
  return `${ev(1)} && sleep ${Math.max(0.02, holdMs / 1000).toFixed(2)} && ${ev(0)}`;
}

/** Press keys one after another, e.g. ["DOWN", "DOWN", "OK"]. */
export async function pressKeys(dev: Device, keys: KeyName[], opts: { holdMs?: number; gapMs?: number } = {}): Promise<void> {
  const gap = Math.max(0, opts.gapMs ?? 250) / 1000;
  const platform = keyPlatform(dev);
  const script = keys.map((k) => keyScript(k, "tap", opts.holdMs, platform)).join(` && sleep ${gap.toFixed(2)} && `);
  if (script) await shOk(dev, script);
}
