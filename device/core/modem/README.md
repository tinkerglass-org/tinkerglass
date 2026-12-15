# Modem (`core.modem`)

Core module for DJI O4 Air Unit (`za530`, firmware `01.00.0400` / build `29696`). Selects the Sparrow2 CP TDD radio link profile in volatile RAM, configurable over USB via `tg config core.modem profile=...` or the Tinkerglass web app.

## Profiles

| Setting | CP policy | Behavior |
|---|---|---|
| `stock` (default) | unpatched `cp.img` | Stock firmware behavior (modem is not touched) |
| `standard` | `0` | Fixed Mode 2 (`2.5 ms`, 28 km) |
| `long_range` | `1` | Starts in Mode 2 for link handshake, switches to Mode 4 (`5.0 ms`, ~39–41 km) when `peer_count < 2` |
| `adaptive` | `3` | Mode 2 normally, switches to Mode 4 only after bitrate collapse |

Policy `2` (fixed Mode 4 from 0 m) cannot complete link search/handshake and is intentionally not exposed.

## Safety

- Strictly volatile: nothing is written to `/system`, `/vendor/modem_firmware`, or flash partitions.
- Defaults to `stock`, leaving stock modem firmware completely untouched until the user selects another profile.
- Gated on the exact stock `cp.img` SHA-256; on any mismatch the service refuses to patch and leaves the stock modem untouched.
- Stopping the Tinkerglass session or power-cycling the air unit restores stock modem firmware.
- **Not yet validated on hardware** — verify on a bench setup before flying.
