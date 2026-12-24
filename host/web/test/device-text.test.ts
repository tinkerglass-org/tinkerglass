// The app's device words: the Goggles' text stays as it was; the O4 Air Unit (headless) names
// no menu and no goggles.
import assert from "node:assert/strict";
import { test } from "node:test";
import { firmwareInfo } from "../../core/src/contract.ts";
import { phaseText, powerDialog, workingText } from "../src/lib/device-text.ts";

test("the Goggles 3, the N3 and an unknown platform keep the card's text", () => {
  for (const fw of [undefined, null, firmwareInfo("01.00.1600", "zv902"), firmwareInfo("01.00.0900", "zv300")]) {
    const t = phaseText(fw, false, false);
    assert.deepEqual(t.titles, { running: "Mods are running", starting: "Mods are starting", paused: "Mods are paused", stopped: "Mods are stopped", lost: "Lost the goggles" });
    assert.equal(t.lost, "The page lost its connection to the goggles (the cable, the USB port, or another program took them over). "
      + "This page picks them up again by itself once they are back. If the goggles were switched off and on, click Reconnect.");
    assert.equal(t.running, "Find them in the goggles' menu until you switch the goggles off.");
    assert.equal(phaseText(fw, true, true).running, "Find them in the goggles' menu until the goggles restart (this is a try).");
    assert.equal(phaseText(fw, false, true).running, "Find them in the goggles' menu, now and after every power-on.");
    assert.equal(t.starting, "The goggles' menu is restarting with the mods.");
    assert.equal(t.stopped, "The goggles show their normal menu. Start the mods to use them.");
  }
});

test("the O4 Air Unit's card names the unit and no menu", () => {
  const o4 = firmwareInfo("01.00.0400", "za530");
  const all = [phaseText(o4, false, false), phaseText(o4, true, false), phaseText(o4, false, true)];
  assert.equal(all[0].titles.lost, "Lost the unit");
  assert.equal(all[0].running, "They run on the unit until you switch it off.");
  assert.equal(all[1].running, "They run on the unit until it restarts (this is a try).");
  assert.equal(all[2].running, "They run on the unit, now and after every power-on.");
  for (const t of all) assert.doesNotMatch(JSON.stringify(t), /goggles|menu/);
});

test("the power box and the progress card keep the Goggles' words and name the unit on the O4", () => {
  for (const fw of [undefined, firmwareInfo("01.00.1600", "zv902"), firmwareInfo("01.00.0900", "zv300")]) {
    assert.deepEqual(powerDialog(fw), {
      heading: "Goggles power",
      note: "As with the power button: the mods stop on the way.",
      title: { off: "Switch the goggles off?", reboot: "Reboot the goggles?" },
      text: {
        off: "They switch off as with the power button. The connection drops; the power button turns them on again, with the mods as they are.",
        reboot: "They restart with the mods as they are now (about a minute). The connection drops in the meantime; this page picks them up again by itself.",
      },
    });
    assert.deepEqual(workingText(fw), {
      writing: "Writing to the goggles now.",
      writeWarn: "Do not unplug them or switch them off until this step ends.",
      keep: "Keep the goggles plugged in. Their screen goes dark for a moment while the menu restarts.",
      slow: "the details below say what the goggles do",
      endTry: "Ends the temporary install now, as a restart would: the stock UI comes back and the installed version on the goggles is current again.",
    });
  }
  const o4 = firmwareInfo("01.00.0400", "za530");
  assert.equal(powerDialog(o4).title.off, "Switch the unit off?");
  assert.equal(workingText(o4).writing, "Writing to the unit now.");
  for (const t of [powerDialog(o4), workingText(o4)])
    assert.doesNotMatch(JSON.stringify(t), /goggles|menu|power button|stock UI|screen/i);
});
