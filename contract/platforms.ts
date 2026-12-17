// The platforms tinkerglass has a contract for: one folder each (contract/<platform>/device.json and
// firmware.json, full copies, each the only source of knowledge about its model). `TARGET` is the one
// this build is for; code reads the contract through here, never by path.
import zv300Device from "./zv300/device.json" with { type: "json" };
import zv300Firmware from "./zv300/firmware.json" with { type: "json" };
import zv902Device from "./zv902/device.json" with { type: "json" };
import zv902Firmware from "./zv902/firmware.json" with { type: "json" };

export const platforms = {
  zv902: { device: zv902Device, firmware: zv902Firmware },
  zv300: { device: zv300Device, firmware: zv300Firmware },
};

export type PlatformId = keyof typeof platforms;

export const TARGET = "zv902" satisfies PlatformId;

export const device = platforms[TARGET].device;
export const firmware = platforms[TARGET].firmware;
