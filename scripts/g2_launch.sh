#!/bin/sh
# G2 (zv900) TinkerGlass launch script
# Requires: ADB connected to G2 (verify device first!), selinux_devmem at /data/local/tmp/
# Usage: ./scripts/g2_launch.sh [serial]

set -e

SERIAL="${1:-${TG_SERIAL:-$(adb devices | awk "NR==2{print \$1}")}}"
BASE="/data/tg"

# Safety: verify this is actually the G2
DEVICE=$(adb -s "$SERIAL" shell getprop ro.product.device 2>/dev/null | tr -d '\r\n')
if [ "$DEVICE" != "e3t_zv900" ]; then
    echo "ERROR: device reports '$DEVICE', expected 'e3t_zv900' — aborting"
    echo "       If G3 is also connected, unplug it or pass the correct serial"
    exit 1
fi

echo "[1/5] Setting SELinux permissive..."
adb -s "$SERIAL" shell /data/local/tmp/selinux_devmem 0

echo "[2/5] Stopping stock dji_glasses..."
adb -s "$SERIAL" shell stop dji_glasses
sleep 2

echo "[3/5] Labeling TG files..."
adb -s "$SERIAL" shell chcon -R u:object_r:system_file:s0 "$BASE/"

PRELOAD="$BASE/lib/loader.so:$BASE/core/display.so:$BASE/core/menu.so:$BASE/mods/analog/analog.so:$BASE/mods/background/background.so:$BASE/mods/osd_fonts/osd_fonts.so:$BASE/mods/sounds/sounds.so"

echo "[4/5] Launching dji_glasses with TG in dji_glasses SELinux context..."
adb -s "$SERIAL" shell "
    export LD_PRELOAD='$PRELOAD'
    export TG_CURRENT_DIR='$BASE'
    export TG_EXPECT='loader display menu analog background osd_fonts sounds'
    runcon u:r:dji_glasses:s0 setsid /system/bin/dji_glasses -g -f </dev/null >/dev/null 2>&1 &
"

sleep 5

echo "[5/5] Checking..."
PID=$(adb -s "$SERIAL" shell pidof dji_glasses 2>/dev/null)
if [ -n "$PID" ]; then
    echo "OK: dji_glasses PID=$PID running"
    adb -s "$SERIAL" shell "tail -5 /data/tinkerglass/log/tinkerglass.log"
else
    echo "FAIL: dji_glasses not running — check logcat"
    adb -s "$SERIAL" shell "logcat -d | grep -E 'signal 11|SIGSEGV|dji_glasses' | tail -5"
    exit 1
fi
