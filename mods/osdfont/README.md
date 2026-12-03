# Betaflight OSD font (`osdfont`)

Experimental. Draws the Betaflight OSD (MSP DisplayPort) on the goggles with a font you upload
instead of DJI's. There are two fonts, and each one has its own upload in the app:

| Slot | File | Sheet | Glyph cell | Used when |
|---|---|---|---|---|
| `font_hd` | `font_hd.tgf` | 576×540 | 36×54 | the OSD is HD (verified as the live one on 01.00.1600) |
| `font_auto` | `font_auto.tgf` | 704×660 | 44×66 | the OSD is Auto |

- A font you don't upload stays DJI's.
- The setting **Use my OSD font** (on by default) switches the mod off without deleting the files.
- An upload, a removal or a change of the setting shows the next time the UI starts. The fonts are read once at start, and the UI loads a font the first time a Betaflight OSD appears.
- INAV fonts are not touched.

Id: `osdfont` for now. Upstream's naming rule for non-official mods is `<owner>_<name>`
(docs/mods.md); the maintainers decide which applies.

## The `.tgf` file

All numbers are little-endian. The file is exactly `16 + width × height × 4` bytes: 1,244,176
for HD and 1,858,576 for Auto.

| Offset | Size | Field |
|---|---|---|
| 0 | 4 | magic `TGF1` |
| 4 | 2 | width: 576 (HD) or 704 (Auto); must match the slot |
| 6 | 2 | height: 540 or 660; must match the slot |
| 8 | 2 | columns: 16 |
| 10 | 2 | rows: 10 |
| 12 | 4 | flags: bit 0 = the pixels are premultiplied by alpha; other bits 0 |
| 16 | w·h·4 | pixels, top row first, each B, G, R, A (alpha 0–255) |

- The sheet is a 16×10 grid of cells. The glyph for Betaflight character code *n* (0x00–0x9F) is the cell at column *n* & 15, row *n* >> 4.
- A file that fails any check is ignored, its font stays DJI's, and the log says why.
- [tgf.h](tgf.h) holds the format, the checks and the alpha conversion.

**Alpha.** Embedded Wizard blends premultiplied pixels (dst = src + dst·(256 − A)/256), so
each of B, G and R is at most A, and A = 0 means all four are 0. This is inferred from how
01.00.1600's renderer blends and hasn't yet been checked on screen with a partly transparent
pixel. A file with flag bit 0 set is used as it is. A file with bit 0 clear
(straight alpha) is premultiplied when it is read: c′ = (c·a + 127) / 255.
`TGF_EW_PREMULTIPLIED` in tgf.h records this.

## Making a font

A `.tgf` is made from a Betaflight font picture in the format msp-osd (wtfos) and Walksnail use:
a PNG with 256 glyphs stacked top to bottom in a column, 36×54 or 24×36 pixels each, RGBA with
straight alpha. A wider picture holds more columns side by side (pages or colour variants); only
the first column is used, and only codes 0x00–0x9F, the ones the sheet holds.

```sh
node mods/osdfont/tools/png2tgf.ts <in.png> <out.tgf> [--target=hd|auto] [--preview=out.png]
```

- `--target` picks the slot: `hd` (default, 576×540) or `auto` (704×660).
- 36×54 glyphs go to HD 1:1; 24×36 glyphs are scaled ×1.5; Auto scales to 44×66. Scaling
  averages areas on premultiplied pixels, so edges don't get dark fringes.
- Code 0x00 is what empty OSD cells show; it is always written fully transparent.
- `--preview` writes the sheet over dark grey as a PNG, to check the glyph order before uploading.
- The converter is [web/convert.ts](web/convert.ts) (no DOM or Node APIs, so a web page can use
  it); the CLI adds a small PNG reader ([tools/png.ts](tools/png.ts): 8-bit, non-interlaced).
  Tests: [test/convert.test.ts](test/convert.test.ts), on synthetic fonts.

**Bring your own font.** No font picture ships with this mod: the common packs carry their
own licences, or none stated, so they are not redistributed here.

An upload panel in the app (`web/Panel.svelte`, converting in the browser like the background
mod's) would be easier for users, but docs/mods.md keeps web panels to first-party mods, so
that is the maintainers' decision.

## How it works

The UI loads a Betaflight OSD font through `EwLoadResource(<font>)`, which calls
`EwLoadBitmap`. DJI's bitmap can't be edited in place, because Embedded Wizard's surface cache
drops idle surfaces and decodes them again from the stock resource. So the mod interposes both
functions:

1. While `MxDisplayPortBFHDFont` or `MxDisplayPortBFAutoFont` loads, the `EwLoadBitmap` hook makes
   a new RGBA bitmap (`EwCreateBitmap`).
2. It copies the uploaded sheet into the bitmap and returns it. It doesn't call the stock
   loader.
3. A created bitmap has no resource behind it, so the cache never drops it. The UI frees it with
   `EwFreeBitmap` like the stock one.

**Failures.** If any step fails, the stock loader runs and the font stays DJI's. `tg_mod_init`
always returns 0.

**Files and memory.**
- The files are read and checked once, in `tg_mod_init`. The hooks do no file I/O.
- The sheets stay in memory, about 1.2 MB for HD and 1.8 MB for Auto, so a font that the UI
  frees and loads again gets the custom sheet again.

**Hook rules.** As in `core.display`:
- the real functions are resolved lazily (`RTLD_NEXT`);
- the hooks only act in the process that ran init;
- there is no `__thread` (emulated TLS at API 28).

**Validated on the goggles (01.00.1600)**, see [docs/safety.md](../../docs/safety.md): this mod
replacing the HD font at load, under SELinux enforcing, with the 0.1.1 runtime in RAM. Not yet:
the Auto font on screen, main's runtime, the upload from the app, long flights, low memory.

Tests (`pnpm test`, [test/](test)):
- the file checks (every field, the exact length, a sheet in the wrong slot);
- premultiply and its inverse;
- the row copy into a padded lock;
- tgf.h's slots against mod.json (file names; `max_kb` holds a full file);
- the settings schema.
