# Head Gestures (`head_gestures`)

Hands-free cockpit controls powered by the **DJI Goggles 3** built-in 100 Hz 6-axis head IMU (`core.hub`).
Trigger quick actions without taking your hands off the radio sticks.

## Default Gestures

| Gesture | Default Action | Description |
|---|---|---|
| **Turn Left** (×2) | **Telemetry HUD** | Opens a translucent theme-aware avionics HUD card for 5 s (trigger again to dismiss early) |
| **Turn Right** (×2) | **Toggle Record** | Starts or stops the goggles' 1080p DVR (`RecordManager`) |
| **Tilt Up** (×2) | **Off** (configurable) | Optional third gesture slot |

## Trigger Modes (Anti-False-Positive Design)

1. **Double gesture (default, recommended for flight):** Requires two deliberate turns in the same direction within 1.5 s, with a 60 ms glitch filter, 45 % hysteresis return zone, cross-axis rejection (`1.35×` dominant axis), roll rejection (`> 45°`), adaptive yaw-drift recentering (`τ = 3 s`), and a 1.5 s refractory cooldown. Normal flying head movement and casual glances never misfire.
2. **Hold (0.6 s):** Keep your head turned past the threshold angle for 0.6 s continuously.
3. **Single flick:** One crisp turn past the threshold and return to center.

## Available Actions

- **Telemetry HUD** — Non-blocking translucent overlay card (`core.display` overlay, styled by your active `mods/themes` palette) showing real live device telemetry:
  - Goggles battery %, charging state, and pack temperature (`/blackbox/system/system.log` `real_soc` / `temperature`)
  - SoC CPU median temperature (`/sys/devices/platform/soc/.../omc/temp0..7`) & RF temperature
  - Cooling fan RPM and target %
  - MicroSD card free space (`/mnt/media_rw/sdcard0/DCIM`, fallback `/data/tinkerglass`)
  - O4 link / Analog / Armed badge, live flight timer (while armed), and DVR recording timer
  - Live horizontal yaw attitude tape with threshold ticks and numeric yaw/pitch readout
- **Toggle Record** — Starts or stops the goggles' native 1080p DVR via `RecordManager`, verifying the real DJI return code before showing status feedback (`DVR RECORDING`, `DVR STOPPED`, or `DVR UNAVAILABLE` when no video source / microSD is ready).
- **Quick Mute** — Silences or restores goggles buzzer tones immediately without changing your `Sounds` pack.
- **Real View** — Toggles front-camera Real View using `VirtualLvManager::triggerVirtualToggleRequestByIMU()` (default PiP mode on Goggles 3) with automatic fallback to `VstManager::triggerNormalVstToggleRequest()` (full-screen mode). Automatically blocked while armed or in Analog FPV mode for safety.
- **Open Console** — Opens the tinkerglass console (`core.settings`). Automatically blocked while armed.

## Important Compatibility Note (Avata 2 Native Head Tracking)

`core.hub` shares the MCU attitude bus (`test:3`) with DJI's native Head Tracking. When flying standard FPV quads (O3/O4 Air Unit or Analog) where DJI Head Tracking is off, `head_gestures` operates with zero interference. If you fly an Avata 2 with DJI's stock gimbal Head Tracking, switch **Head Gestures** off on `More → tinkerglass → Mods → Head Gestures` first — closing the subscriber immediately releases `test:3` back to DJI.

## Bench Testing Recommendation

This mod is marked `beta`. Test it on the bench on DJI Goggles 3 (`01.00.1600`) before flying with it enabled.
