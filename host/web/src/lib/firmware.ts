// The firmware warning: shown on every page while connected goggles run a firmware other than
// the tested one (untested, or not known at all), however the connection came about.
import { firmwareListText, platformName, type FirmwareInfo } from "#core/contract.ts";
import { installsEnforcing } from "#core/selinux.ts";

export interface FirmwareWarning {
  title: string;
  body: string;
}

export function firmwareWarning(fw: FirmwareInfo | null, connected: boolean): FirmwareWarning | null {
  if (!connected || !fw || fw.status === "supported") return null;
  const flat = installsEnforcing(fw)
    ? ` Support for the ${platformName(fw.platform)} is experimental.` : "";
  const advisory = fw.platform === "zv902"
    ? " Do not update to 01.00.1700 yet — it is not supported."
    : "";
  const supported = fw.supported.length ? fw.supported : fw.latest ? [fw.latest] : [];
  const supportedText = supported.length === 1 ? `${supported[0]} only` : firmwareListText(supported);
  return {
    title: fw.version ? `Untested firmware ${fw.version}` : "Unknown firmware",
    body: (supported.length
      ? `tinkerglass supports firmware ${supportedText}. Mods may crash the goggles' menu (it comes back by itself) ` +
        `or not work at all.${advisory}`
      : `tinkerglass has no supported firmware for the ${platformName(fw.platform)} yet. Mods may crash the goggles' menu (it comes back by itself) ` +
        `or not work at all.`) + flat,
  };
}
