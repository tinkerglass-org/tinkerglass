# DJI Goggles N3 (`e3t_zv300`) hardware reference

Read-only hardware facts for **DJI Goggles N3 (`e3t_zv300`, fw `01.00.0900`)** gathered from
OpenN3Display `v0.4.2` (`38f6c0d`, GPL-3.0-or-later) to guide tinkerglass platform and mod work
without duplicating effort with open N3 ports.

> **Status:** Nothing in this document claims tinkerglass hardware validation on Goggles N3.
> Each hardware claim below cites OpenN3Display's live read-only verification on `e3t_zv300`
> fw `01.00.0900`; re-verify on your target unit and firmware before relying on it in code.

## Safety and licensing constraints

- Follow [AGENTS.md](../AGENTS.md): never write `/system` (dm-verity, no recovery), never run
  DJI self-test scripts, and never commit DJI files, firmware dump bytes, decompiled code,
  serials, or keys.
- **OpenN3Display provenance:** Use only `v0.4.2` (`d7a7bd6` / `38f6c0d`) or later files marked
  `GPL-3.0-or-later` (or `MIT` / `Apache-2.0` as listed in OpenN3Display's
  `THIRD_PARTY_NOTICES.md`). Never copy files from `v0.4.0` or `v0.4.1`, where first-party code
  used PolyForm Strict 1.0.0.
- Note that OpenN3Display's GPL-3.0 section 7 linking permission covers only its own four
  programs (`n3_analog_disp`, `mod_n3_menu.so`, `n3_video0_rx`, `n3_dxgi_nvenc.exe`), not
  AnalG3N- or analog-n3-descended receiver/radio hook files.
- Check per-file `SPDX-License-Identifier` headers before porting any code (GPL-3.0-or-later
  may be combined with AGPL-3.0-or-later under section 13).

## Hardware census (absent subsystems)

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
  - ARGB8888 `gfx0`: width must also align to 256 bytes (e.g. `384 px` -> `1536 B` stride);
    unaligned widths shear diagonally.
- **`debug_hub_init` interposition (`u:r:su:s0` only):** `libcodec_debug_hub.so` calls
  `inotify_add_watch("/data/codec_debug_hub/")` inside `vdec_open`, which asserts under
  `u:r:su:s0`. Standalone `vdec0` clients running as `su` can interpose
  `int debug_hub_init(void **out, void *cfg)` (exported with `-Wl,--export-dynamic`, writing a
  non-NULL dummy handle to `*out` and returning `0`) to avoid device modifications. Processes
  running inside `dji_services` do not need this workaround.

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

## Relationship to open N3 ports

Two upstream PRs carry the main N3 port work (do not duplicate them):

- **`tinkerglass` PR #228** (`TamairNV/tinkerglass` branch `n3/core-port`): per-platform
  contract/build (`zv300`), SDK `tg_sym.h`, enforcing `vendor_flat` backend with two-domain
  `/vendor` push (`vendorpush.ts`), MD5-gated `gps.default.so` boot hook, and `dji_blackbox`
  root ADB/service transport.
  - Known review items to follow up on after or alongside PR #228: the referenced
    `docs/t1-enforcing.md` file is not present on the branch; `vendorpush.ts` introduces a
    second `/vendor` writer alongside `tgd` (should be reflected in `AGENTS.md` and
    `docs/safety.md`); `contract/firmware.json` still marks `zv300` `01.00.0900` as
    `untested` / `boot_start: false`; and uninstall, other units/firmware, and web install are
    not yet tested on hardware.
- **`tinkerglass-mod-analog` PR #28** (`TamairNV/tinkerglass-mod-analog` branch `n3/port`):
  per-platform contract tables, N3 zero-seize stub, 2-chain CP FM8 offload, DC tracker, gain
  runtime, and DVR.
  - Follow-up candidates from OpenN3Display `v0.4.2` (GPL-3.0-or-later, after PR #28 lands):
    - `sdr/n3_gain_map.h`: fills the `0x08 -> 0x0e` (15–17 dB) gain step gap with `0x0a`/`0x0c`
      (4–6 dB steps) and preserves template restore records.
    - `sdr/n3_agc_step.h`: faster unlocked step-down rule for overloaded near-VTX links.
    - `sdr/s2_dcf.h`: shorter 5/8-sample chord-fit DC tracker with shrunk-circle sync weighting.
    - `n3_lk_load.h`: CP idle signature check with AP-only fallback (note: the top comment of
      OpenN3Display's `s2_cp_hook_n3.c` still cites Goggles 3's `0x00004118`; use `n3_lk_load.h`
      and the mod contract addresses for N3).
