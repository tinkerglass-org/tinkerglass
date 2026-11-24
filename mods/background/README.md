# Background (`background`)

Chooses the home screen (idle) background of the goggles: More → tinkerglass → Background.
DJI's screensaver is left as it is: it changes pictures while the goggles are worn but idle.

| Background | What it is |
|---|---|
| tinkerglass (default) | the tinkerglass mark, a ring with a dot in the app's accent colour, softly lit in the middle of deep ink |
| Dusk | the sky after sunset: deep blue at the top to a dim violet and rose at the bottom, with layered haze |
| Aurora | two folding curtains at different heights: a bright green hem along a wandering lower edge, rays fading to violet above it, a faint pink fringe below; a night sky with faint stars |
| Stars | a quiet starfield with a dim band of the Milky Way across it and a dark lane of dust in the band |
| Contours | a topographic map: thin teal contour lines (every fifth one stronger) over gently shaded terrain |
| Graphite | neutral dark grey, a soft light from the top left, a vignette and film grain |
| My picture | the picture you upload in the app (DJI's picture while there is none) |
| DJI picture | the stock picture |

A new background shows at once: the mod asks the UI to load the picture again (on the UI
thread, through `core.display`); no restart.

The drawn backgrounds are dark (mean luminance under 40 of 255), so DJI's white text stays
readable on them and dark pixels cost the OLED screens little power. Each is drawn on the
goggles the first time you choose it (the log says how long it took), kept as
`data/background/gen-<name>-<version>.jpg` and replaced when you choose another. Settings
from version 2 (`enabled`) keep showing what they showed until you choose something.

## Look at them on a PC

```sh
pnpm exec tsx mods/background/test/preview.ts out/backgrounds
```

writes each one into `out/backgrounds/` (any directory; without one, a new temporary
directory) as the very JPEG the goggles would write. `out/` is not committed.

## How it works

The stock UI loads `/system/etc/extern_bitmap/background_disconnect.jpg` once when it starts;
its image loader decodes JPEG in hardware. The mod interposes `open`/`openat` in `dji_glasses`
and serves another file for this name; `/system` is never touched. Your picture comes from the
app, which converts it to a 1920×1080 JPEG, uploads it to
`/data/vendor/tinkerglass/data/background/` and chooses "My picture".

The drawn backgrounds come from [gen.c](gen.c) (noise, gradients, a star list, computed in
8-line strips) and [jpeg.c](jpeg.c), a small baseline JPEG encoder that writes the structure of
DJI's own pictures (JFIF, 4:4:4, the standard Huffman tables; quality 92). Both use integer
arithmetic or plain IEEE float without fused multiply-add and without libm, so a preset is the
same file on the goggles as on a PC; the host tests pin each one with a sha256. On a PC a
preset takes 0.1–0.16 s and at most 0.9 MB of memory; the files are 90–270 KB; the code adds
about 30 KB to the bundle. A low-priority thread draws the chosen preset when the menu starts;
if the UI asks for it before it is done, the image loader's thread waits for it. Bump
`BG_GEN_VERSION` in [gen.h](gen.h) whenever a preset's pixels change: the goggles then
redraw their cached file.

Tests (`pnpm test`, [test/](test)): every preset decodes, with a decoder written separately
from the encoder, to what was drawn; it stays dark behind the menu column, the status and the
notifications; it matches its recorded checksum; the choice and its fallbacks (unknown values,
no uploaded picture, version 2 settings); the settings schema.

Planned: slow procedural motion on the video plane under a transparent UI background; it
needs checks on the goggles first ([docs/architecture.md](../../docs/architecture.md#backgrounds)).
