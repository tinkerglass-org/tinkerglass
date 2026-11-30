# fontprobe

Research tool: it logs which fonts the Embedded Wizard renderer opens and which glyphs it
draws, and changes nothing.

The stock UI draws all of its text through the bitmap font engine of the Embedded Wizard
runtime (`libewrte_gfx_soft.11.00.so`). That engine's entry points are exported and are called
through the library's PLT, so a preloaded module can observe them. Every hook here calls the
real function through `dlsym(RTLD_NEXT, …)` and returns its result untouched — the UI is
byte-identical to the stock one; the log is the product.

```
I fontprobe open DuFontOSDFontSize32 ascent=31 descent=7 leading=0 colors=16 glyphs=193 defchar=1
I fontprobe metrics DuFontOSDFontSize32 ascent=31 descent=7 leading=0 defchar=1
D fontprobe glyph DuFontOSDFontSize32 code=0x0054 ox=-1 oy=-21 w=22 h=22 advance=20
I fontprobe draw DuFontOSDFontSize32 code=0x0054 (first in range 0x0000)
I fontprobe surface DuFontOSDFontSize32 pixel1=0x…018 pitch1x=1 pitch1y=2048 pixel2=0x0 clut=0x0
```

What each line means:

| Line | From | Meaning |
|---|---|---|
| `open` | `EwFntOpen` | a font resource was opened; the fields are the resource's own (ascent, descent, leading, colours, glyph count, default codepoint) |
| `metrics` | `EwFntGetMetrics` | what the renderer got back, once per font |
| `glyph` | `EwFntGetGlyphMetrics` | box of the first *N* distinct codepoints per font (`max_codes`) |
| `draw` | `EwFntLoadGlyph` | the first codepoint rasterised in each 256-code range, per font |
| `surface` | `EwFntLoadGlyph` | one dump per font of the destination (`XSurfaceMemory`) |
| `loads` | `EwFntLoadGlyph` | a total per font every 1024 loads |
| `layout asks` | `EwFntIsGlyphAvailable` | whether the layout ever asks about a font |

The destination dump is the interesting one for a font-replacement mod: `pitch1x = 1`,
`pitch1y = 2048`, `pixel2`/`clut` empty means the engine wants **8-bit coverage, one plane,
one byte per pixel**, at `pixel1 + y * pitch1y + x * pitch1x`. A replacement glyph source only
has to write that.

The structures it reads (`XFntRes`, `XSurfaceMemory`, the `dtnf` magic) are the public Embedded
Wizard platform headers — `ewextfnt.h` and `ewgfxdriver.h`, shipped in every EW platform
package — not anything reverse engineered.

```sh
./tg dev build --only=fontprobe --experimental
./tg dev push fontprobe --experimental        # RAM try; a reboot undoes it
./tg logs --mod=fontprobe --since=5m
./tg dev push --undo                          # back to the stock UI
```

Settings: `enabled` (log at all) and `max_codes` (distinct codepoints logged per font, 0-4096).
`draw`/`surface`/`glyph` lines are bounded by those; `loads` is one line per 1024 glyphs per
font.

SPDX-License-Identifier: AGPL-3.0-or-later
