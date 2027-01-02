#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Cross-build a standalone Cortex-A7 Linux pipe filter, with no deployment.
set -euo pipefail
cd "$(dirname "$0")/.."
out=${1:-out/g2-bench/rows}
mkdir -p "$out"
zig=${ZIG:-$(command -v zig || true)}
if [ -z "$zig" ]; then zig="$HOME/Developer/tools/zig-aarch64-macos-0.15.2/zig"; fi
src=mods/analog
flags=(-std=gnu11 -O3 -ffp-contract=off -Wall -Wextra -DTG_RECEIVER_LAYOUT=2 -DCVBS_OUT_YUV -DCVBS_ROW_SINK)
units=("$src/pigeon/worker.c" "$src/pigeon/sender.c" "$src/pigeon/encoder.c" "$src/view/fm_cvbs_demod.c")
receiver=("$src/pigeon/unpack.c" "$src/pigeon/receiver.c")
cc -O2 "$src/test/g2_rows_signal.c" -lm -o "$out/signal"
cc "${flags[@]}" "${units[@]}" -lm -o "$out/rows-host"
cc -O3 -Wall -Wextra -DTG_RECEIVER_LAYOUT=2 "${receiver[@]}" -o "$out/unpack-host"
"$zig" cc -target arm-linux-musleabi -mcpu=cortex_a7 -static -s "${flags[@]}" "${units[@]}" -lm -o "$out/rows-arm"
"$zig" cc -target aarch64-linux-musl -static -s -O3 -DTG_RECEIVER_LAYOUT=2 "${receiver[@]}" -o "$out/unpack-arm64"
file "$out/rows-arm" "$out/unpack-arm64"
