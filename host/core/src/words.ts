// How hosts name the connected device in a sentence: an air unit (contract headless) is not goggles.
import type { FirmwareInfo } from "./contract.ts";

/** The words for the device: `the` ("the goggles"), the verbs that agree with it (`are`, `were`)
 *  and the object `them`. Without the platform's facts, the Goggles' words. */
export function deviceWords(fw?: Pick<FirmwareInfo, "headless"> | null) {
  return fw?.headless
    ? { the: "the unit", are: "is", were: "was", them: "it" }
    : { the: "the goggles", are: "are", were: "were", them: "them" };
}

/** What `tg reboot`, `tg shutdown` and the app's power buttons say once the session took the request. */
export function powerText(fw: Pick<FirmwareInfo, "headless"> | null | undefined, off: boolean): string {
  const w = deviceWords(fw);
  return `${w.the} ${w.are} ${off ? "switching off" : "rebooting"}`;
}

/** The install's wait for tgd's health check. tgd's clock starts with the UI it spawns; a headless
 *  unit spawns none, so there it starts with the session. */
export function healthWaitText(fw: Pick<FirmwareInfo, "headless"> | null | undefined, seconds: number): string {
  return `waiting for the health check (${seconds} s after ${fw?.headless ? "the session" : "the UI"} started)…`;
}

/** The uninstall's last line, from tgd's message: a headless unit has no stock UI to name. */
export function uninstalledText(fw: Pick<FirmwareInfo, "headless"> | null | undefined, message: string): string {
  return fw?.headless ? message : `${message}; the stock UI is running`;
}
