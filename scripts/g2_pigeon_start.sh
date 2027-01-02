#!/usr/bin/env bash
# g2_pigeon_start.sh — Pigeon die analog bringup + SDR daemon for Goggles 2.
# Runs from Mac. Boots the die with volatile plaintext images (no modem-pub_key),
# deploys pigeon_iq_tx to the die via pigeon_adb, and starts pigeon_sdr_daemon
# on the host goggles.
#
# Usage:
#   ./scripts/g2_pigeon_start.sh [--freq 5658] [--std ntsc]
#   ./scripts/g2_pigeon_start.sh --skip-bringup   # die already booted
#   ./scripts/g2_pigeon_start.sh --stop            # restore 100% stock
#   ./scripts/g2_pigeon_start.sh --status          # check state
#
# Safety: volatile LK mode-0 (no modem-pub_key), never touches /system /vendor
# bootloader OTP efuse RPMB. Power cycle = 100% stock.
# SPDX-License-Identifier: AGPL-3.0-or-later
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PRODUCT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
source "$SCRIPT_DIR/g2_pigeon_stock.sh"
ODJI_DIR="$PRODUCT_DIR/../sources/repos/opendji"
SDR_DIR="$ODJI_DIR/sdr"
PIGEON_TOOLS="$ODJI_DIR/tools/pigeon"
OGS_DIR="$PRODUCT_DIR/../sources/repos/dji-firmware-tools"
FW_BACKUP="${TG_PIGEON_VENDOR_DIR:-$HOME/Developer/g2-firmware-archive/pull/vendor/modem_firmware/pigeon/pigeon}"
ADB="${ADB:-adb}"
SERIAL="${TG_SERIAL:?Set TG_SERIAL to the goggles serial}"
FREQ_MHZ="${TG_FREQ:-5658}"
STD="${TG_STD:-ntsc}"
HALVES=120
STAGE_DIR="/data/local/tmp"
ODJI_DEVICE_DIR="$STAGE_DIR/odji"
MODE="start"
SKIP_BRINGUP=0
USE_7M68=0
NO_DAEMON=0

adb_sh() { $ADB -s "$SERIAL" shell "$@"; }

find_pigeon_dev() {
    adb_sh 'for d in /sys/bus/usb/devices/*; do
        [ -f "$d/idVendor" ] || continue
        if [ "$(cat "$d/idVendor" 2>/dev/null)" = "2ca3" ] && [ "$(cat "$d/idProduct" 2>/dev/null)" = "5002" ]; then
            printf "/dev/bus/usb/%03d/%03d\n" "$(cat "$d/busnum")" "$(cat "$d/devnum")"
            break
        fi
    done' | tr -d '\r\n'
}

while [ $# -gt 0 ]; do
    case "$1" in
        --stop|--restore) MODE="stop"; shift ;;
        --status)  MODE="status"; shift ;;
        --skip-bringup) SKIP_BRINGUP=1; shift ;;
        --freq)    FREQ_MHZ="$2"; shift 2 ;;
        --std)     STD="$2"; shift 2 ;;
        --serial)  SERIAL="$2"; shift 2 ;;
        --7m68)    USE_7M68=1; shift ;;
        --no-daemon) NO_DAEMON=1; shift ;;
        *) echo "Usage: $0 [--freq MHZ] [--std ntsc|pal] [--skip-bringup] [--no-daemon] [--stop] [--status]" >&2; exit 1 ;;
    esac
done

# Verify target is G2
device=$(adb_sh "getprop ro.product.device" 2>/dev/null | tr -d '\r')
if [ "$device" != "e3t_zv900" ]; then
    echo "ERROR: device='$device', expected e3t_zv900 (Goggles 2). Refusing." >&2
    exit 1
fi

if [ "$MODE" = "status" ]; then
    echo "=== Pigeon USB (2ca3:5002) ==="
    adb_sh 'for d in /sys/bus/usb/devices/2-1:1.*; do
        [ -f "$d/bInterfaceClass" ] || continue
        echo "$(basename "$d"): $(cat "$d/bInterfaceClass")/$(cat "$d/bInterfaceSubClass")/$(cat "$d/bInterfaceProtocol")"
    done 2>/dev/null || true'
    echo "=== analog.status ==="
    adb_sh "cat $ODJI_DEVICE_DIR/analog.status 2>/dev/null || echo '(none)'"
    echo "=== pigeon-daemon.log (tail) ==="
    adb_sh "tail -n 10 $ODJI_DEVICE_DIR/pigeon-daemon.log 2>/dev/null || echo '(none)'"
    echo "=== pigeon_iq_tx on die ==="
    DEV="$(find_pigeon_dev || true)"
    [ -n "$DEV" ] && adb_sh "$STAGE_DIR/pigeon_adb $DEV 'ps | grep pigeon_iq_tx; cat /tmp/iq_tx.log 2>/dev/null | tail -3'" 2>/dev/null || echo "(pigeon_adb not available)"
    exit 0
fi

if [ "$MODE" = "stop" ]; then
    DEV="$(find_pigeon_dev || true)"
    if [ -n "$DEV" ]; then
        echo "[1/3] Stopping pigeon_iq_tx on die..."
        adb_sh "$STAGE_DIR/pigeon_adb $DEV 'touch /tmp/pigeon_stop; i=0; while [ \$i -lt 30 ]; do ps | grep -q \"[p]igeon_iq_tx\" || break; sleep 0.1; i=\$((i+1)); done' 2>/dev/null || true"
    fi
    echo "[2/3] Stopping pigeon_sdr_daemon..."
    adb_sh "echo stop > $ODJI_DEVICE_DIR/analog.cmd 2>/dev/null || true; sleep 0.4; for p in \$(pidof pigeon_sdr_daemon 2>/dev/null); do kill -9 \$p 2>/dev/null || true; done"
    echo "[3/3] Restoring 100% stock Pigeon..."
    python3 "$SDR_DIR/pigeon_bringup.py" --restore -s "$SERIAL"
    echo "Stock restore complete. Power cycle also restores stock."
    exit 0
fi

# --- MODE: start ---
echo "=== G2 Pigeon Analog Start ==="
echo "freq=${FREQ_MHZ} MHz  std=${STD}  serial=${SERIAL}"

# Refuse a persistent destination even when the receiver build itself is volatile.
require_ram_target() {
    local result
    result=$(adb_sh "test \"\$(getprop ro.product.device)\" = e3t_zv900 &&
        grep -q '^tmpfs $STAGE_DIR tmpfs ' /proc/mounts && echo ram-stage" | tr -d '\r')
    [ "$result" = ram-stage ] || { echo "Standalone launcher needs a G2 RAM stage. Use g2_pigeon_stage.sh." >&2; exit 1; }
}
require_ram_target
# The standalone launcher must use the same reviewed pair as the menu.
SDR_DIR=$(bash "$SCRIPT_DIR/g2_pigeon_build.sh")
OUT_IMGS="$SDR_DIR/images"
[ -s "$SDR_DIR/pigeon_sdr_daemon" ] || exit 1

# Verify die_probe
DIE_USB_DIR="$SDR_DIR/die-usb"
[ -f "$DIE_USB_DIR/die_probe" ] || {
    echo "ERROR: $DIE_USB_DIR/die_probe not found. Build it first." >&2
    exit 1
}

if [ "$SKIP_BRINGUP" -eq 0 ]; then
    stock=$(g2_check_stock "$FW_BACKUP") || exit 1
    # Verify stock firmware backup exists locally
    [ -f "$FW_BACKUP/normal.img" ] || {
        echo "ERROR: Stock Pigeon firmware not at $FW_BACKUP/. Pull from /vendor/modem_firmware/pigeon/ first." >&2
        exit 1
    }

    mkdir -p "$OUT_IMGS"

    echo "[1/6] Building volatile plaintext Pigeon images (freq=${FREQ_MHZ} MHz)..."
    uv run --with cryptography python3 "$PIGEON_TOOLS/pigeon_patch_analog.py" \
        --vendor-dir "$FW_BACKUP" \
        --ogs-path "$OGS_DIR" \
        --hook-bin "$SDR_DIR/pigeon_rta7_hook.bin" \
        --freq "$FREQ_MHZ" \
        --out-dir "$OUT_IMGS"

    python3 -I "$SCRIPT_DIR/g2_pigeon_pair.py" "$SDR_DIR" --cp "$OUT_IMGS/cp_analog_plain.img"
    require_ram_target
    g2_check_stock "$FW_BACKUP" "$stock" >/dev/null || exit 1
    echo "[2/6] Pushing die_probe + volatile images to goggles..."
    $ADB -s "$SERIAL" push "$DIE_USB_DIR/die_probe" "$STAGE_DIR/die_probe" >/dev/null
    $ADB -s "$SERIAL" push "$OUT_IMGS/normal_adb_plain.img" "$STAGE_DIR/normal_volatile.img" >/dev/null
    $ADB -s "$SERIAL" push "$OUT_IMGS/cp_analog_plain.img" "$STAGE_DIR/cp_volatile.img" >/dev/null
    $ADB -s "$SERIAL" push "$OUT_IMGS/info_plain.img" "$STAGE_DIR/info_volatile.img" >/dev/null
    adb_sh "chmod 755 $STAGE_DIR/die_probe"

    echo "[3/6] Booting volatile Pigeon via LK (no modem-pub_key)..."
    adb_sh "for p in \$(pidof pigeon_sdr_daemon 2>/dev/null); do kill -9 \$p 2>/dev/null || true; done"
    python3 "$SDR_DIR/pigeon_bringup.py" \
        --normal "$OUT_IMGS/normal_adb_plain.img" \
        --cp "$OUT_IMGS/cp_analog_plain.img" \
        --info "$OUT_IMGS/info_plain.img" \
        --keepalive \
        -s "$SERIAL"
else
    echo "[1-3/6] Skipping Pigeon bringup (--skip-bringup)..."
fi

DEV="$(find_pigeon_dev)"
if [ -z "$DEV" ]; then
    echo "ERROR: Pigeon 2ca3:5002 not found on USB after bringup" >&2
    exit 1
fi
echo "    Pigeon online at $DEV"

echo "[4/6] Deploying pigeon_adb + pigeon_sdr_daemon to goggles..."
require_ram_target
adb_sh "mkdir -p $ODJI_DEVICE_DIR"
$ADB -s "$SERIAL" push "$SDR_DIR/pigeon_adb" "$STAGE_DIR/pigeon_adb" >/dev/null
$ADB -s "$SERIAL" push "$SDR_DIR/pigeon_sdr_daemon" "$STAGE_DIR/pigeon_sdr_daemon" >/dev/null
adb_sh "chmod 755 $STAGE_DIR/pigeon_adb $STAGE_DIR/pigeon_sdr_daemon"

DAEMON_RATE=""
TX_RATE=""
if [ "$USE_7M68" -eq 1 ]; then
    DAEMON_RATE="--7m68"
    TX_RATE="7m"
fi

if [ "$NO_DAEMON" -eq 0 ]; then
    echo "[5/6] Starting pigeon_sdr_daemon (--${STD} ${DAEMON_RATE} --freq ${FREQ_MHZ})..."
    adb_sh "for p in \$(pidof pigeon_sdr_daemon 2>/dev/null); do kill -9 \$p 2>/dev/null || true; done"
    adb_sh "$STAGE_DIR/pigeon_sdr_daemon -d --${STD} ${DAEMON_RATE} --freq ${FREQ_MHZ} $DEV"
else
    echo "[5/6] Skipping pigeon_sdr_daemon (--no-daemon: TG capture_pigeon reads bulk10 directly)"
fi

echo "[6/6] Pushing pigeon_iq_tx to Pigeon die and starting it..."
# Kill any old pigeon_iq_tx
adb_sh "$STAGE_DIR/pigeon_adb $DEV 'touch /tmp/pigeon_stop; sleep 0.2; pkill -9 pigeon_iq_tx 2>/dev/null || true; sleep 0.2; rm -f /tmp/tx.b64 /tmp/pigeon_iq_tx /tmp/pigeon_stop /tmp/iq_tx.log; ps | grep \"[p]igeon_iq_tx\" || true'" 2>/dev/null || true

# Transfer pigeon_iq_tx to die via base64 over pigeon_adb
B64=$(base64 < "$SDR_DIR/pigeon_iq_tx" | tr -d '\n')
pos=0
len=${#B64}
while [ "$pos" -lt "$len" ]; do
    chunk="${B64:$pos:1600}"
    adb_sh "$STAGE_DIR/pigeon_adb $DEV 'printf %s $chunk >> /tmp/tx.b64'" >/dev/null
    pos=$((pos + 1600))
done

adb_sh "$STAGE_DIR/pigeon_adb $DEV 'busybox base64 -d /tmp/tx.b64 > /tmp/pigeon_iq_tx && chmod +x /tmp/pigeon_iq_tx && busybox nohup /tmp/pigeon_iq_tx $HALVES $TX_RATE >/tmp/iq_tx.log 2>&1 </dev/null &'"

sleep 2

echo ""
echo "=== G2 Pigeon launch requested, receiver identity and video unverified ==="
echo "    freq=${FREQ_MHZ} MHz  std=${STD}"
echo "    pigeon_sdr_daemon → SHM @ $ODJI_DEVICE_DIR"
echo "    pigeon_iq_tx → USB bulk10 → FM phase stream"
echo ""
echo "Status: $0 --status"
echo "Stop:   $0 --stop"
