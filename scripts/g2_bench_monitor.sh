#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Read the G2 viewer's actual stream and decoder counters. The E3T and
# Pigeon do not share a physical address space. Never sample E3T RAM here.
set -euo pipefail
export ADB_LIBUSB=1
ADB=${ADB:-adb}
interval=${1:-1}
freq=${TG_ANALOG_FREQ:-5658}
[[ "$interval" =~ ^[1-9][0-9]*$ && "$freq" =~ ^5[0-9]{3}$ ]] || exit 2
serial=${TG_SERIAL:-$("$ADB" get-serialno)}
[[ -n "$serial" && "$serial" != unknown ]] || exit 1
last=0
stale=0
echo "Keep the VTX off while checking the baseline. Waiting for new $freq MHz samples."
while :; do
    snapshot=$("$ADB" -s "$serial" shell '
        [ "$(getprop ro.product.device)" = e3t_zv900 ] || exit 1
        echo G2
        tail -n 100 /data/tinkerglass/run/analog/service.log 2>/dev/null | grep "g2_trace us=" | tail -n 1
    ' | tr -d '\r')
    [[ "${snapshot%%$'\n'*}" == G2 ]] || { echo "G2 identity unavailable" >&2; exit 1; }
    row=$(printf '%s\n' "$snapshot" | awk -v freq="$freq" '
        /g2_trace us=/ {
            for (i=1; i<=NF; i++) { split($i,a,"="); v[a[1]]=a[2] }
            if (v["us"] ~ /^[0-9]+$/ && v["mhz"] == freq && v["samples"] ~ /^[1-9][0-9]*$/ &&
                v["vertical"] ~ /^[01]$/ && v["acquiring"] == "0" && v["discarded"] ~ /^[0-9]+$/ &&
                v["samples"]+0 > v["discarded"]+0) print v["us"]
        }')
    if [[ -n "$row" ]] && (( row > last )); then
        # The first line could predate this run. Require a second timestamp.
        if (( last > 0 )); then
            printf '[%s] %s\n' "$(date +%H:%M:%S)" "${snapshot#*$'\n'}"
            if [[ ${TG_BENCH_ONCE:-0} == 1 ]]; then exit 0; fi
        fi
        last=$row
        stale=0
    else
        stale=$((stale+1))
        if (( stale >= 6 )); then
            echo "No advancing $freq MHz decoder samples. Check the viewer and sender. Keep VTX off." >&2
            exit 1
        fi
    fi
    sleep "$interval"
done
