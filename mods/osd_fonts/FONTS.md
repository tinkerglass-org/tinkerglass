# Fonts and symbols in osd_fonts

The overlay presets (`assets/bf-*.dpf`, `assets/inav-*.dpf` in the bundle) are built from the
sources in `fonts/` when the bundle is built (`presets.ts`): rescaled into the goggles' atlas cells
and code order, colour kept. The `.ofa` atlases of the goggles' own OSD text are built by
`gen_ofa.py` (rasterised or rescaled to the cap heights of the four stock OSD faces and stored as
8-bit coverage). The mod's own code is AGPL-3.0-or-later; the art keeps its licence.

| Files | Source | Licence |
|---|---|---|
| `fonts/betaflight/*.mcm` (`bf-*.dpf`) | `resources/osd/1/{betaflight,clarity,default,bold,digital,large,vision}.mcm` in [betaflight-configurator][bf], unchanged | GPL-3.0, `LICENSE-GPL3.txt` |
| `fonts/inav/36x54/` (`bf-inav.dpf`, `inav-*.dpf`) | `resources/osd/digital/default/36x54` in [inav-configurator][inav], unchanged | GPL-3.0, `LICENSE-GPL3.txt` |
| `goggles-inav.ofa` | INAV's digital OSD set, `resources/osd/digital/default/24x36` in [inav-configurator][inav] | GPL-3.0, `LICENSE-GPL3.txt` |
| `fonts/atkinson/*.png` (`*-atkinson.dpf`), `goggles-atkinson.ofa` | Atkinson Hyperlegible 1.006, Copyright 2020 Braille Institute of America, Inc.; the PNGs are its ASCII cells rasterised at the two cell sizes | SIL OFL 1.1, `OFL.txt` |

Neither configurator names an author for its individual fonts; the licence is the repository's.
The preferred form of the GPL art is in those two repositories at the linked commits, and the
files in `fonts/` are copied from them as they are.

Nothing of DJI's art is in these files: `dji` serves nothing (the overlay and the goggles' text
stay with the stock engine). A font you upload stays under its own licence.

[inav]: https://github.com/iNavFlight/inav-configurator/tree/95504dcea167685e2f9adb08f5f17d6ff1a7462f/resources/osd
[bf]: https://github.com/betaflight/betaflight-configurator/tree/6217355e08dec272de5c2fae43bae7427ca78377/resources/osd
