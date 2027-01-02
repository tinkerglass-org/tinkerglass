#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Start a fixed R1 bench run on an already deployed G2. No firmware staging.
set -euo pipefail
export ADB_LIBUSB=1
ADB=${ADB:-adb}
DIR="$(cd "$(dirname "$0")" && pwd)"
[[ ${TG_ANALOG_FREQ:-5658} == 5658 ]] || { echo "This bench run is for R1 (5658 MHz) only." >&2; exit 2; }
"$ADB" kill-server
"$ADB" start-server
export TG_SERIAL=${TG_SERIAL:-$("$ADB" get-serialno)}
[[ -n "$TG_SERIAL" && "$TG_SERIAL" != unknown ]] || exit 1
adb_sh() { "$ADB" -s "$TG_SERIAL" shell "$@" | tr -d '\r'; }
fail() { echo "$* Keep VTX off." >&2; exit 1; }
[[ $(adb_sh 'getprop ro.product.device') == e3t_zv900 ]] || fail "Expected G2."
receipt="$DIR/../out/g2-bench/last-stage.sha256"
expected=$(shasum -a 256 "$DIR/g2_pigeon_ondevice.sh" | cut -d' ' -f1)
grep -Fqx "$expected  pigeon_ondevice.sh" "$receipt" || fail "Restage the current receiver script."
bash "$DIR/g2_pigeon_stage.sh" --verify || fail "RAM stage did not verify."
log="$DIR/../out/g2-bench/bench-$(date +%Y%m%d_%H%M%S).log"
echo "Recording $log. Keep the VTX off."
# Resolve the active mod relative to the live supervisor, including versioned
# or temporary deploy directories. Do not launch a second supervisor.
result=$(adb_sh '
    [ "$(getprop ro.product.device)" = e3t_zv900 ] || exit 1
    set -- $(pidof tgd)
    [ "$#" = 1 ] || exit 1
    exe=$(readlink "/proc/$1/exe") || exit 1
    [ -x "${exe%/bin/tgd}/mods/analog/bin/analog_view" ] || exit 1
    cmd=/data/tinkerglass/data/analog/analog.cmd
    [ ! -L "$cmd" ] && echo "set-mode analog band R ch 1 freq 5658" >> "$cmd" && echo requested
') || fail "Could not confirm Tinker and request R1."
[[ "$result" == requested ]] || fail "Analog command unconfirmed."
for i in {1..45}; do
    state=$(adb_sh 'cat /data/tinkerglass/data/analog/analog.status 2>/dev/null' || true)
    if grep -qx 'state=viewing' <<<"$state" && grep -qx 'freq_mhz=5658' <<<"$state"; then
        bash "$DIR/g2_pigeon_stage.sh" --verify-running || fail "Sender identity unconfirmed."
        exec bash "$DIR/g2_bench_monitor.sh" 1 | tee -a "$log"
        exit 0
    fi
    sleep 2
done
fail "Viewer did not reach R1."
