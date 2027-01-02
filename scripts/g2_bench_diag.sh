#!/usr/bin/env bash
# g2_bench_diag.sh — Comprehensive G2 analog bench diagnostics.
# Run from the Mac with the goggles on ADB.
# Usage: ./scripts/g2_bench_diag.sh [--serial SERIAL]
# SPDX-License-Identifier: AGPL-3.0-or-later
set -uo pipefail
export ADB_LIBUSB=1

SERIAL="${TG_SERIAL:-987654321ABCDEF}"
while [ $# -gt 0 ]; do
    case "$1" in
        --serial) SERIAL="$2"; shift 2 ;;
        *) echo "Usage: $0 [--serial SERIAL]" >&2; exit 1 ;;
    esac
done

adb_sh() { adb -s "$SERIAL" shell "$@"; }

if [ "$(adb_sh 'getprop ro.product.device' | tr -d '\r')" != e3t_zv900 ]; then
    echo "Expected G2. Stopping." >&2
    exit 1
fi

echo "=== G2 Bench Diagnostic $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="

echo ""
echo "--- 1. Device identity ---"
adb_sh 'getprop ro.product.device; getprop ro.build.display.id; cat /proc/version | head -1' 2>&1

echo ""
echo "--- 2. SELinux ---"
adb_sh 'cat /sys/fs/selinux/enforce; getenforce' 2>&1

echo ""
echo "--- 3. Pigeon die USB ---"
adb_sh '
  for d in /sys/bus/usb/devices/*/; do
    vid=$(cat "$d/idVendor" 2>/dev/null)
    pid=$(cat "$d/idProduct" 2>/dev/null)
    [ -z "$vid" ] && continue
    echo "$d: vid=$vid pid=$pid"
  done
' 2>&1

echo ""
echo "--- 4. TinkerGlass deployment ---"
adb_sh '
  echo "tgd running: $(pidof tgd)"
  echo "analog_view running: $(ps -A | grep analog_view | grep -v grep | awk "{print \$1}")"
  ls -la /data/tinkerglass/mods/analog/ 2>/dev/null | head -5
  echo "mod index:"
  cat /data/tinkerglass/index 2>/dev/null | head -20
' 2>&1

echo ""
echo "--- 5. Pigeon staging (tmpfs) ---"
adb_sh '
  mount | grep tinkerglass/pigeon
  ls -la /data/tinkerglass/pigeon/ 2>/dev/null
  echo "receiver.sha256:"
  cat /data/tinkerglass/pigeon/receiver.sha256 2>/dev/null | head -3
' 2>&1

echo ""
echo "--- 6. Requested tuning code and recent sender replies ---"
adb_sh '
  cat /data/tinkerglass/pigeon/pigeon_nf.req 2>/dev/null
  grep -E "acknowledged NF|mailbox accepted|No matching sender reply" /data/tinkerglass/run/analog/service.log | tail -5
' 2>&1

echo ""
echo "--- 7. Recent G2 sample and decoder counters ---"
adb_sh '
  grep -E "g2_trace us=|radio: Pigeon .*kB/s" /data/tinkerglass/run/analog/service.log | tail -10
' 2>&1

echo ""
echo "--- 8. Analog service status ---"
adb_sh '
  echo "status:"
  cat /data/tinkerglass/data/analog/analog.status 2>/dev/null
  echo ""
  echo "pigeon_nf.ready:"
  cat /data/tinkerglass/pigeon/pigeon_nf.ready 2>/dev/null
  echo ""
  echo "service log (last 15):"
  tail -15 /data/tinkerglass/run/analog/service.log 2>/dev/null
' 2>&1

echo ""
echo "--- 9. Display state ---"
adb_sh '
  echo "gui_hide lease:"
  cat /data/tinkerglass/run/display/gui_hide 2>/dev/null || echo "none"
  echo "gui_hidden:"
  cat /data/tinkerglass/run/display/gui_hidden 2>/dev/null || echo "none"
  echo ""
  echo "dri summary (planes):"
  cat /sys/kernel/debug/dri/0/summary 2>/dev/null | head -20
  echo ""
  echo "dmesg display (last 10):"
  dmesg | grep -iE "vop|plane|display|frame" | tail -10
' 2>&1

echo ""
echo "--- 10. TG log (last 15) ---"
adb_sh 'tail -15 /data/tinkerglass/log/tinkerglass.log 2>/dev/null' 2>&1

echo ""
echo "=== Diagnostic complete. Log snapshots alone do not prove a live picture. ==="
