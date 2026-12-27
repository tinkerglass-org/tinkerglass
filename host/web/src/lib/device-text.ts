// The app's words for the device where they differ on an air unit (contract headless), which has no
// menu, no screen and no power button and is not goggles. The Goggles' text is pinned in
// test/device-text.test.ts.
import type { FirmwareInfo } from "#core/contract.ts";
import { deviceWords } from "#core/words.ts";

export type Phase = "running" | "starting" | "paused" | "stopped" | "lost";

/** `ram`: a temporary install runs; `bootOn`: boot start is on. The paused text is the card's own
 *  (it carries markup). */
export function phaseText(fw: Pick<FirmwareInfo, "headless"> | null | undefined, ram: boolean, bootOn: boolean) {
  const w = deviceWords(fw);
  const titles: Record<Phase, string> = {
    running: "Mods are running", starting: "Mods are starting", paused: "Mods are paused", stopped: "Mods are stopped", lost: `Lost ${w.the}`,
  };
  if (fw?.headless) return {
    titles,
    lost: "The page lost its connection to the unit (the cable, the USB port, or another program took it over). "
      + "This page picks it up again by itself once it is back. If the unit was switched off and on, click Reconnect.",
    running: `They run on the unit${ram ? " until it restarts (this is a try)" : bootOn ? ", now and after every power-on" : " until you switch it off"}.`,
    starting: "The unit's session is restarting with the mods.",
    stopped: "The unit runs as it came from DJI. Start the mods to use them.",
  };
  return {
    titles,
    lost: "The page lost its connection to the goggles (the cable, the USB port, or another program took them over). "
      + "This page picks them up again by itself once they are back. If the goggles were switched off and on, click Reconnect.",
    running: `Find them in the goggles' menu${ram ? " until the goggles restart (this is a try)" : bootOn ? ", now and after every power-on" : " until you switch the goggles off"}.`,
    starting: "The goggles' menu is restarting with the mods.",
    stopped: "The goggles show their normal menu. Start the mods to use them.",
  };
}

/** The power box in the developer tools: its heading, note and the confirmation for each action. */
export function powerDialog(fw: Pick<FirmwareInfo, "headless"> | null | undefined) {
  if (fw?.headless) return {
    heading: "Unit power",
    note: "The mods stop on the way.",
    title: { off: "Switch the unit off?", reboot: "Reboot the unit?" },
    text: {
      off: "It switches off. The connection drops; it starts again, with the mods as they are, when its power is cycled.",
      reboot: "It restarts with the mods as they are now. The connection drops in the meantime; this page picks it up again by itself.",
    },
  };
  return {
    heading: "Goggles power",
    note: "As with the power button: the mods stop on the way.",
    title: { off: "Switch the goggles off?", reboot: "Reboot the goggles?" },
    text: {
      off: "They switch off as with the power button. The connection drops; the power button turns them on again, with the mods as they are.",
      reboot: "They restart with the mods as they are now (about a minute). The connection drops in the meantime; this page picks them up again by itself.",
    },
  };
}

/** The progress card's cautions and the End try button's tooltip. */
export function workingText(fw: Pick<FirmwareInfo, "headless"> | null | undefined) {
  if (fw?.headless) return {
    writing: "Writing to the unit now.",
    writeWarn: "Do not unplug it or switch it off until this step ends.",
    keep: "Keep the unit plugged in.",
    slow: "the details below say what the unit does",
    endTry: "Ends the temporary install now, as a restart would: the installed version on the unit is current again.",
  };
  return {
    writing: "Writing to the goggles now.",
    writeWarn: "Do not unplug them or switch them off until this step ends.",
    keep: "Keep the goggles plugged in. Their screen goes dark for a moment while the menu restarts.",
    slow: "the details below say what the goggles do",
    endTry: "Ends the temporary install now, as a restart would: the stock UI comes back and the installed version on the goggles is current again.",
  };
}
