# Native MP4 Wallpaper for DJI Goggles 3

A small experimental TinkerGlass mod that lets the DJI Goggles 3 use an MP4 video as its home-screen background. The video loops in the background while the normal Goggles UI remains usable.

This started as a personal project that I vibecoded over a few days. It works well enough for my own use, so I'm sharing it as a work in progress.

## What it does

- Plays an MP4 as the Goggles 3 home-screen background.
- Uses the Goggles' existing DJI media player rather than adding a separate video decoder.
- Loops the video while leaving the normal UI available.
- Yields the video plane to an active DJI O4 live feed, then resumes the wallpaper when the O4 feed releases it.
- Keeps the original static background as the fallback when no usable video is available.

## Requirements

- DJI Goggles 3.
- TinkerGlass.
- An SD card containing the wallpaper video.
- Both the Background and Analog FPV modules enabled. Analog FPV is required for the shared decoder-ownership coordination, even if you do not use analog video.

The tested setup was DJI Goggles 3 firmware `01.00.1600`, TinkerGlass `0.4.0-dev`, Background `4.6.0`, and Analog FPV `0.3.3`. Other firmware versions and hardware have not been qualified.

## Video setup

1. Put the MP4 on the Goggles' SD card in `DCIM/100MEDIA/`.
2. For the setup tested during development, name it `background.mp4`.
3. Insert the SD card and start the Goggles.

The implementation also checks `wallpaper.mp4` first; when that file is absent or invalid, it falls back to `background.mp4`. Use a video format, codec, resolution, and bitrate supported by the DJI media player.

## Installation

This is a TinkerGlass source contribution, not a standalone app or installer. Start with a TinkerGlass checkout, then apply the changed files from this project to their matching paths in that checkout. Build and install TinkerGlass using its normal development instructions. Keep both Background and Analog FPV enabled for MP4 wallpaper playback.

Do not replace the entire TinkerGlass repository with this feature's files. Only the files included in the feature change belong in the corresponding paths.

## Known limitation

The Gallery-detection logic has a bounded scan. On the tested Goggles home screen, a large 1,061-child view group can exceed that bound and be conservatively mistaken for Gallery activity. When that happens, the mod restores the original background bitmap and releases the media player, then automatically starts the wallpaper again from `0:00` when the home screen is available.

In my testing this has tended to happen after roughly 17-20 video loops, although the timing can vary. It is a known work-in-progress limitation rather than a failure of O4 handoff. I have not found it disruptive in normal use.

## Hardware testing

On DJI Goggles 3 firmware `01.00.1600`, the MP4 wallpaper and O4 handoff passed three consecutive O4 connect/disconnect cycles. The O4 feed took priority while connected, and the wallpaper visibly recovered after disconnection.

This is limited testing on one Goggles 3 firmware version. It is not a claim of compatibility with other Goggles models or firmware versions. Long-duration use, live replacement of the video file, and other media formats still need more testing.

## Project status

Experimental / beta. It works on my setup, but use it at your own risk and expect bugs. Contributions, testing reports, and improvements are welcome.

## Credits and license

This feature is built on TinkerGlass. Preserve the upstream project's copyright notices, `LICENSE`, and `NOTICE` files when redistributing. The Background module declares `AGPL-3.0-or-later`; see the repository's license files for the applicable terms.
