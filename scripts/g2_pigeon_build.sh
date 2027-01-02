#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Offline only. Print the verified directory on stdout for the staging caller.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo="$here/../../sources/repos/opendji"
out="$here/../out/g2-bench"
mkdir -p "$out"
for tool in arm-none-eabi-gcc arm-none-eabi-objcopy clang; do
    command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 1; }
done
build=$(mktemp -d "$out/receiver.XXXXXXXX")
rev=$(git -C "$repo" rev-parse --verify '8ba0a59^{commit}')
git -C "$repo" archive "$rev:sdr" | tar -x -C "$build"
(cd "$build" && bash build.sh) >&2
python3 -I "$here/g2_pigeon_pair.py" "$build" >&2
printf '%s\n' "$rev" > "$build/source-revision"
(cd "$build" && shasum -a 256 pigeon_iq_tx pigeon_rta7_hook.bin > SHA256SUMS)
printf '%s\n' "$build"
