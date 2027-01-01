#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Offline only. Pass paths to 250 ms FM-S8 windows. No ADB or radio access.
set -eu
[ "$#" -gt 0 ] || { echo "Pass one or more quarter-second .s8 files" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
sdr=${OPENDJI_SDR:-"$here/../../../../sources/repos/opendji/sdr"}
[ -f "$sdr/fm_cvbs_demod.c" ] || { echo "Set OPENDJI_SDR to the OpenDJI sdr directory" >&2; exit 2; }
work=$(mktemp -d)
trap 'rm -f "$work/control.c" "$work/control" "$work/ntsc.s8" "$work/TinkerGlass" "$work/TinkerGlass-raw" "$work/OpenDJI"; rmdir "$work"' EXIT
cat > "$work/control.c" <<'C'
#define main sync_test_main
#include "sync_test.c"
#undef main
int main(void) {
    for (int i=0; i<3840000; ++i)
        putchar((unsigned char)(int8_t)lround(127*video(i)/M_PI));
    return ferror(stdout);
}
C
cc -O2 -I"$here" "$work/control.c" -lm -o "$work/control"
"$work/control" > "$work/ntsc.s8"
cc -O2 -DREFERENCE -I"$sdr" "$here/g2_fm_replay.c" "$sdr/fm_cvbs_demod.c" -lm -o "$work/OpenDJI"
cc -O2 -DUNFILTERED "$here/g2_fm_replay.c" "$here/../view/fm_cvbs_demod.c" -lm -o "$work/TinkerGlass-raw"
cc -O2 "$here/g2_fm_replay.c" "$here/../view/fm_cvbs_demod.c" -lm -o "$work/TinkerGlass"
# Compare the captured video itself before isolating the effects of repeats
# on a clean control. Each decoder checks both FM polarities.
for clip in "$@"; do
    for decoder in TinkerGlass-raw TinkerGlass OpenDJI; do
        printf 'capture=%s/%s decoder=%s\n' "$(basename "$(dirname "$clip")")" "$(basename "$clip")" "$decoder"
        "$work/$decoder" "$clip"
    done
done
uv run --offline "$here/g2_stream_audit.py" --control "$work/ntsc.s8" \
    --decoder "$work/TinkerGlass-raw" --decoder "$work/TinkerGlass" --decoder "$work/OpenDJI" "$@"
