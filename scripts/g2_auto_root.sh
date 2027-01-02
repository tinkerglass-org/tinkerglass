#!/usr/bin/env bash
# g2_auto_root.sh — Host-side auto-root daemon for DJI Goggles 2 (V01.15).
#
# Detects G2 on USB without ADB, triggers DUML 0x64 root, configures RNDIS,
# and optionally plants persistent-ADB hooks.
#
# This is the host-side complement to g2_persistent_adb.sh. Together they
# provide two layers of automatic ADB:
#   1. On-device sys_perf hooks (boot-adb.sh) — works when no Mac is connected
#   2. This host daemon — works as a fallback and for first-time setup
#
# Usage:
#   ./scripts/g2_auto_root.sh              # one-shot: root if G2 is on USB
#   ./scripts/g2_auto_root.sh --loop       # poll every 8s until Ctrl-C
#   ./scripts/g2_auto_root.sh --setup      # root + plant persistent hooks
#
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PRODUCT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ODJI_DIR="$PRODUCT_DIR/../sources/repos/opendji"
ADB="${ADB:-adb}"
SERIAL="${TG_SERIAL:-987654321ABCDEF}"
export ADB_LIBUSB=1
LOOP=0
SETUP=0

for arg in "$@"; do
  case "$arg" in
    --loop) LOOP=1 ;;
    --setup) SETUP=1 ;;
    --serial=*) SERIAL="${arg#*=}" ;;
  esac
done

log() { echo "$(date '+%F %T') [g2-auto] $*"; }

g2_on_usb() {
  system_profiler SPUSBDataType 2>/dev/null | grep -q '0x2ca3' 2>/dev/null
}

adb_up() {
  $ADB -s "$SERIAL" shell "echo ok" 2>/dev/null | grep -q ok
}

rndis_route() {
  local iface
  iface=$(ifconfig 2>/dev/null | grep -B1 '192.168.60' | head -1 | cut -d: -f1)
  if [ -z "$iface" ]; then
    for iface in $(ifconfig -l 2>/dev/null); do
      case "$iface" in en*)
        if ifconfig "$iface" 2>/dev/null | grep -q 'status: active'; then
          if ifconfig "$iface" 2>/dev/null | grep -q 'inet 192.168'; then
            continue
          fi
          sudo -n ifconfig "$iface" alias 192.168.60.1 netmask 255.255.255.255 2>/dev/null
          sudo -n route add -host 192.168.60.2 -interface "$iface" 2>/dev/null
          break
        fi
      ;; esac
    done
  fi
  ping -c1 -W2 192.168.60.2 >/dev/null 2>&1
}

do_root() {
  log "G2 detected on USB. Checking ADB..."

  if adb_up; then
    log "ADB already active."
    return 0
  fi

  log "No ADB. Sending DUML 0x64 root..."

  # Kill any stale adb
  pkill -9 -f adb 2>/dev/null
  sleep 2
  $ADB start-server 2>/dev/null
  sleep 2

  # Use our shell.py DUML tool if available
  local shell_py="$ODJI_DIR/src/shell.py"
  if [ ! -f "$shell_py" ]; then
    shell_py="$PRODUCT_DIR/tools/root/shell.py"
  fi
  if [ ! -f "$shell_py" ]; then
    log "ERROR: No DUML shell.py found."
    return 1
  fi

  # Send DUML 0x64 to enable ADB
  uv run --with pyusb python3 -I "$shell_py" --enable-adb 2>&1 | tail -5
  sleep 5

  # Restart ADB server
  pkill -9 -f adb 2>/dev/null
  sleep 2
  $ADB start-server 2>/dev/null
  sleep 3

  if adb_up; then
    log "ADB is up! Verifying device..."
    local dev
    dev=$($ADB -s "$SERIAL" shell "getprop ro.product.device" 2>/dev/null | tr -d '\r\n')
    if [ "$dev" = "e3t_zv900" ]; then
      log "Confirmed: G2 (e3t_zv900)"

      # Set SELinux permissive
      $ADB -s "$SERIAL" shell "setenforce 0" 2>/dev/null
      log "SELinux: permissive"

      # Disable auto power-off
      $ADB -s "$SERIAL" shell "mkdir -p /data/sysmode; touch /data/sysmode/ac103_disable_shutdown" 2>/dev/null
      log "Auto power-off: disabled"

      if [ "$SETUP" = "1" ]; then
        log "Planting persistent ADB hooks..."
        bash "$SCRIPT_DIR/g2_persistent_adb.sh" --serial "$SERIAL" --yes
      fi

      return 0
    else
      log "WARNING: Device is '$dev', not G2. Skipping."
      return 1
    fi
  else
    log "ADB still not up after DUML root. Check USB cable."
    return 1
  fi
}

# --- Main ---
if [ "$LOOP" = "1" ]; then
  log "Starting poll loop (Ctrl-C to stop)..."
  while true; do
    if g2_on_usb; then
      if ! adb_up; then
        do_root
      fi
    fi
    sleep 8
  done
else
  if g2_on_usb; then
    do_root
  else
    log "No G2 detected on USB."
    exit 1
  fi
fi
