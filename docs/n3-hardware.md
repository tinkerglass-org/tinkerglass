# DJI Goggles N3 (`e3t_zv300`) hardware reference

This reference covers firmware **01.00.0900**. The hardware observations come from
[OpenN3Display’s hardware census](https://github.com/nitinbngowda/OpenN3Display/blob/v0.4.2/docs/HARDWARE_AND_HEADTRACKING.md)
and [display tests](https://github.com/nitinbngowda/OpenN3Display/blob/v0.4.2/docs/RESEARCH.md#L95)
at v0.4.2 (`38f6c0d`). A separate read-only probe on a second unit is identified
in the M7 section. These observations do not establish that tinkerglass has been
validated on the N3.

## Safety and licensing constraints

- Follow [AGENTS.md](../AGENTS.md): never write `/system` (dm-verity, no recovery), never run
  DJI self-test scripts, and never commit DJI files, firmware dump bytes, decompiled code,
  serials, or keys.
- **OpenN3Display provenance:** Use only `v0.4.2` (`d7a7bd6` / `38f6c0d`) or later files marked
  `GPL-3.0-or-later` (or `MIT` / `Apache-2.0` as listed in OpenN3Display's
  `THIRD_PARTY_NOTICES.md`). Never copy files from `v0.4.0` or `v0.4.1`, where first-party code
  used PolyForm Strict 1.0.0.
- OpenN3Display's [GPLv3 section 7 linking permission](https://github.com/nitinbngowda/OpenN3Display/blob/v0.4.2/THIRD_PARTY_NOTICES.md#11-linking-permission-gpl-30-section-7)
  applies to the first-party files listed under “our own code”. Section 1.1 permits
  conveying a covered work modified by linking or combining it with DJI's preinstalled
  goggles software, the NVIDIA display driver, or modified versions of either.
  It excludes receiver and radio hook files descended from AnalG3N or analog-n3.
- Check per-file `SPDX-License-Identifier` headers before porting any code (GPL-3.0-or-later
  may be combined with AGPL-3.0-or-later under section 13).

## Hardware capabilities

| Subsystem | Observed on `e3t_zv300` fw `01.00.0900` | Implication for tinkerglass |
|---|---|---|
| Wi-Fi / Bluetooth | **Absent.** Shared `e3t` firmware ships generic userspace tools, but `/sys/class/net/` has only `lo` and `rndis0`, `/sys/class/rfkill/` is empty, no SDIO/PCI/WCN nodes or Wi-Fi drivers exist, and `dji.network_service` is `0`. | Do not assume Wi-Fi mods or wireless cast work natively on N3; USB RNDIS is the built-in network path. |
| Speakers / audio DAC / 3.5 mm jack | **Absent.** Only a piezo warning buzzer exists; `/sys/class/sound/` exposes only `card0` (`Board`) with `snd-soc-dji-dummy-codec.ko`. | Piezo buzzer sounds (as in `mods/sounds`) are relevant; speaker or headphone audio-out features are not. |
| Linux IIO IMU | **Absent.** `/sys/bus/iio/devices/` is empty. | Head tracking must go through the M7 MCU (below), not Linux IIO. |

## Display subsystem

Live `/proc/display/plane` layout on N3 (single LCD panel):

- `VOP 0` (`vop_lcdc0`):
  - `plane 4` (`video`): `VIDEO0`, NV12 scan-out, order 0 (free when idle)
  - `plane 5` (`gfx0`): `1920x1080` ARGB8888, order 2 (owned by `dji_glasses`)
  - `plane 6` (`gfx1`): `1920x1080` ARGB8888, order 1 (owned by `dji_arhome`)
  - `plane 7` (`wrb`): `1920x1080` RGB888 writeback
- `VOP 1` (`vop_lcdc1`): unused (single LCD panel).

Constraints for mods rendering directly via `libduml_hal.so` / `libduml_vcodec.so`:

- **256-byte row stride alignment is mandatory** on VOP planes:
  - NV12 `VIDEO0`: width `1920` requires stride `2048` (already matches `device/lib/ui/ui.c`).
  - ARGB8888 `gfx0`: align the row stride in bytes. At 384 pixels, a 1536-byte row is
    aligned. At 336 pixels, an unpadded 1344-byte row produced diagonal shear.
- Standalone `vdec0` clients running as `su` can encounter an assertion during
  `debug_hub_init` in `libcodec_debug_hub.so`. See the hardware census for the
  observed process context and decoder initialization behavior.

## M7 IMU and head tracking

- Hardware owner: **M7 MCU** (`0x1902` on DUSS / `0x59` over USB DUML), already defined as
  `HOST_IMU_MCU` in [device/core/hub/duss.h](../device/core/hub/duss.h).
- OpenN3Display read-only probes on fw `01.00.0900` confirmed:
  - USB DUML `dst=0x59`, `cmd_set=0x00, cmd_id=0x01` replies `"bsp001"`.
  - USB DUML `dst=0x59`, `cmd_set=0x03, cmd_id=0x2a, payload=0a 00` replies `0a 00 01 01`
    (`GlassesImuStatus` OK).
  - Querying `dji_arhome` (`0x1c06`) with `cmd_set=0x15, cmd_id=0x51, payload=01 0b` from
    `dji_services` returns `03` when no drone/AR session is linked.
- On a second unit running the same firmware, the same read-only M7 ping returned
  `bsp001`, but the IMU status request returned `0a 00 05 05`. The meaning of the
  differing bytes is unverified. Do not require a fixed suffix when identifying the M7.
- Standalone N3 head-tracking support in `core.hub` is **not yet implemented or tested**.

## Related work

[Core PR #228](https://github.com/tinkerglass-org/tinkerglass/pull/228) covers
the `zv300` build and platform contract.
[Analog PR #28](https://github.com/tinkerglass-org/tinkerglass-mod-analog/pull/28)
covers the N3 receiver and DVR. Check the firmware contract and test status in
each project before relying on support for a particular build.
