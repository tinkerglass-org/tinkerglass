# osd_fonts

Choose the typefaces of the OSD. Two parts, each with its own settings, that work independently:

- **The flight controller's overlay** (`bf_font`, `inav_font`): what a Betaflight or INAV flight
  shows (`410 MA/h/KM`, `fly mn`, `ALT 32 M`, `LQ`, `km/h`, the battery and the signal bars).
- **The goggles' own readouts** (`goggles_font`): the voltage, battery, timer and bitrate the
  goggles draw themselves.

Both are drawn by different paths of the UI, so the mod has one hook for each (`osd_fonts.c`,
`goggles_font.c`). The rest of the UI is not touched, and nothing is written to disk.

## The flight controller's overlay

That overlay is not text the goggles rasterise: it is a character grid drawn from four bitmap font
atlases, `MxDisplayPort{BF,INAV}{HD,Auto}Font`. Each is a 16-column sheet of cells whose index is
`code = row*16 + col`; which one is used depends on the goggles' *Canvas layout* (30×16 default,
53×20 HD) and *FC type* (BF / INAV) settings:

| Atlas | Size | Cells | Codes |
|---|---|---|---|
| `MxDisplayPortBFHDFont` | 576×540 | 16×10 of 36×54 | 0x00–0x9F |
| `MxDisplayPortBFAutoFont` | 704×660 | 16×10 of 44×66 | 0x00–0x9F |
| `MxDisplayPortINAVHDFont` | 576×1728 | 16×32 of 36×54 | 0x000–0x1FF |
| `MxDisplayPortINAVAutoFont` | 704×2112 | 16×32 of 44×66 | 0x000–0x1FF |

**One setting per flight controller, one finished file each.** A `.dpf` holds that controller's
two atlases at exactly these sizes, already in the engine's compressed format. The host builds
it ([web/atlas.ts](web/atlas.ts)); the mod checks it once when a setting or the file changes and
then hands the engine the stream in place. Nothing is decoded, composed or encoded on the goggles.

| `bf_font=` | Text | Symbols |
|---|---|---|
| `dji` (default) | DJI's own atlases, nothing served | |
| `betaflight`, `clarity`, `default`, `bold`, `digital`, `large`, `vision` | Betaflight's MAX7456 fonts, 12×18 at an integer 3×, black outline | Betaflight's (`betaflight.mcm`) |
| `inav` | INAV's 36×54 set (1:1 on HD, resampled on Auto) | Betaflight's |
| `atkinson` | Atkinson Hyperlegible, rasterised at DJI's cap | Betaflight's |
| `uploaded` | `data/osd_fonts/osd_fonts-bf.dpf`, made in the app | |

| `inav_font=` | Text | Symbols |
|---|---|---|
| `dji` (default) | DJI's own atlases, nothing served | |
| `inav` | INAV's 36×54 set, all 419 codes | INAV's |
| `atkinson` | Atkinson Hyperlegible | INAV's |
| `uploaded` | `data/osd_fonts/osd_fonts-inav.dpf`, made in the app | |

The text is the ASCII cells 0x20–0x5F; in INAV's code map 0x22, 0x24 and 0x27 are symbols, so
they never take a typeface's text. Colour and partial alpha are kept as the source draws them.
There is no mix with DJI's own symbols: DJI's art is not redistributed, and the goggles no longer
compose.

### Changing it

Both settings are **live**: a new choice costs no UI restart and shows on the next frame. The mod
asks the DisplayPort view to re-read its atlas and hands it a new one, so the engine decodes it
afresh instead of reusing the surfaces it made from the old. Only while there is no view (no
flight controller has sent an OSD since the UI started, or its OSD session has ended) does the
change land with the next OSD session instead. A new upload is picked up the same way; a removed
one is not served.

In the app, each flight controller has a font list and an upload: a font sheet (msp-osd /
Walksnail `.png`, MAX7456 `.mcm`; 256 glyphs for Betaflight, 512 for INAV) becomes the whole file,
symbols and colour included; a `.ttf`/`.otf` gives only the text, over the symbols of the preset
chosen at the time (the controller's own set while that is `dji` or `uploaded`). Uploads are
limited to the slot's `max_kb`.

### The presets

The bundle build makes them from the sources in `fonts/` ([presets.ts](presets.ts), run by
`tg dev build` through `build.generate`); nothing generated is committed. The sources and their
licences: [FONTS.md](FONTS.md).

### The file and its check

```
"DPF1", u16 version 1, u16 sheets
sheets × { char name[32]; u16 cell_w, cell_h, frame_w, frame_h, cols, rows; u32 data_off; 16 B pad }
the streams: GIF-style LZW, 9–12-bit codes LSB first over 32-bit words, CLEAR 0x100, END 0x101;
pixels straight-alpha RGBA
```

The engine gets no stream length and decodes until it has the frame, so the mod serves a file only
when it holds exactly the two sheets of its flight controller at the sizes above, each stream on a
word boundary, and each stream walks (lengths only, [dpf.h](dpf.h) `ew_check`) to exactly the
frame and then END. Anything else leaves DJI's atlases. Host-tested in `test/pack.test.ts`
(every preset, damaged files and fuzzed streams, under ASan with `TG_ASAN=1`).

Verified on the goggles before this rework, with an aircraft sending a Betaflight OSD: the stock
sizes above, the live switch and back to DJI's; a local test build also showed a pack's RGB
colour on the goggles. The
files served as they are, the presets with outlines and colour, and the INAV canvas are **not yet
validated** on hardware. Without an aircraft the goggles never ask for an atlas; when they do,
they load both canvases (BFAuto and BFHD) even with a single canvas selected.

## The goggles' own readouts

The four stock OSD text faces (`DuFontOSDFontSize22/26/32/38`) are bitmap resources compiled into
the UI library. The renderer asks its font engine for each glyph through exported functions, so
`goggles_font.c` answers three of them and passes everything else through:

| Hook | Ours | Otherwise |
|---|---|---|
| `EwFntGetGlyphMetrics` | our glyph's ink, **DJI's advance** | passthrough |
| `EwFntIsGlyphAvailable` | yes for the codepoints we ship | passthrough |
| `EwFntLoadGlyph` | copy 8-bit coverage into the renderer's surface | passthrough |

Two rules make it safe:

- **Layout is DJI's.** The advance (and the horizontal placement of the ink inside it) comes from
  the stock face, only the shapes are ours. Serving our own advances made text wider than the
  space the OSD reserved, and Embedded Wizard then started shrinking and redrawing the label.
- **Anything we do not have stays DJI's.** Missing codepoints, DJI's OSD icons (separate bitmap
  objects, not glyphs) and every other UI font fall through untouched, so nothing turns into
  tofu. `goggles_font=dji` serves nothing at all and is byte-identical to stock.

![goggles_font=dji, atkinson, inav on the goggles](screenshots/goggles-dji-atkinson-inav.png)

*`goggles_font=dji`, `atkinson`, `inav` on the goggles (`tg dev snap`): the readouts change, their
spacing, DJI's icons and the popup's UI font do not.*

| `goggles_font=` | Source | Licence |
|---|---|---|
| `dji` (default) | DJI's own faces, nothing served | — |
| `inav` | INAV's 24×36 character set (`resources/osd/digital/default/24x36`) | GPL-3.0 |
| `atkinson` | Atkinson Hyperlegible | SIL OFL 1.1 |
| `uploaded` | `data/osd_fonts/osd_fonts.ofa`, written by the app | yours |

The INAV/Betaflight character sets are **uppercase only** — 0x20–0x5F is text and 0x60–0xFF is
symbols — so lowercase codepoints are served with the uppercase glyph, and nothing above 0x5F is
taken from the pack. Their cap height (22 px) is native for the OSD 32 px and 38 px faces and is
scaled for 22 and 26.

`goggles_font` is **not live**: the atlas is read when the UI starts, so a change reloads the UI
(about a second). In the app, the card's second section converts any `.ttf`/`.otf` in the browser
(`web/ofa.ts`, the same sizing as `gen_ofa.py --ttf`) or takes a ready `.ofa`, uploads it and
chooses `uploaded`.

### The .ofa atlas

One file holds all four faces:

```
u32 magic "OFA1", u16 version 1, u16 faces (4)          faces are 22, 26, 32, 38 in that order
faces × { u16 ascent, u16 descent, u16 glyphs, u16 0, u32 rec_off, u32 blob_off }
per face: glyphs × 16 B, sorted by code { u16 code, i16 ox, i16 oy, u8 w, u8 h, u8 advance, u8 0, u8 0, u8 0, u32 off }
8-bit coverage per glyph at blob_off + off, w × h, row-major
```

The mod uses a file only if every record and every glyph lies inside it and the codes are sorted
([ofa.h](ofa.h), host-tested in `test/ofa.test.ts` with the bundled atlases, the app's converter
output and damaged files); anything else leaves DJI's faces in place.

The bundled atlases are built offline (needs Pillow) from a TrueType file or INAV's PNG set, with
a checkout of inav-configurator at the commit [FONTS.md](FONTS.md) links:

```sh
git clone --filter=blob:none --sparse https://github.com/iNavFlight/inav-configurator
git -C inav-configurator sparse-checkout set resources/osd
git -C inav-configurator checkout 95504dcea167685e2f9adb08f5f17d6ff1a7462f
python3 mods/osd_fonts/gen_ofa.py --inav inav-configurator/resources/osd/digital/default/24x36
python3 mods/osd_fonts/gen_ofa.py --ttf device/lib/ui/font/AtkinsonHyperlegible-Regular.ttf \
    --out mods/osd_fonts/assets/goggles-atkinson.ofa
```

```sh
./tg config osd_fonts goggles_font=inav|atkinson|dji     # reloads the UI
```

Validated on the goggles (fw 01.00.1600) with the bundled atlases, before this part and the
overlay's shared one library: the OSD readouts draw in the chosen typeface with DJI's spacing,
DJI's icons and every other UI font unchanged, and `dji` serves nothing. Upload from the app is
host-tested; it and both parts active in one UI are not yet validated on the goggles.

Sources, commits and licences of the bundled art: [FONTS.md](FONTS.md). The bundle installs
that file and the licence texts next to the assets.

SPDX-License-Identifier: AGPL-3.0-or-later
