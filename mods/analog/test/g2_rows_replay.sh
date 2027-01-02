#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Native replay only. Each recording is an independent signal acquisition.
set -euo pipefail
if [ "$#" -eq 0 ]; then echo "Pass one or more .s8 recordings" >&2; exit 2; fi
work=$(mktemp -d)
trap 'rm -f "$work/check" "$work/signal"; rmdir "$work"' EXIT
here=$(cd "$(dirname "$0")/.." && pwd)
cc -O3 -std=gnu11 -ffp-contract=off -DCVBS_OUT_YUV -DCVBS_ROW_SINK -DTG_RECEIVER_LAYOUT=2 \
   "$here/test/g2_rows_test.c" "$here/pigeon/"{encoder,receiver}.c "$here/view/fm_cvbs_demod.c" -lm -o "$work/check"
cc -std=gnu11 -O2 "$here/test/g2_rows_signal.c" -lm -o "$work/signal"
for kind in ntsc pal; do
    height=240
    if [ "$kind" = pal ]; then height=288; fi
    printf 'control=%s ' "$kind"
    "$work/signal" "$kind" | "$work/check" "$height" 0 0
done
for path in "$@"; do
    [ -s "$path" ] || exit 2
    for inv in 0 1; do
        printf 'capture=%s/%s invert=%s ' "$(basename "$(dirname "$path")")" "$(basename "$path")" "$inv"
        "$work/check" -1 0 "$inv" < "$path"
    done
done
