#!/system/bin/sh
# g2_analog_testdisp.sh — Plan B: test_disp + LD_PRELOAD analog display on G2
#
# Uses the proven OpenG2 approach: stop compositor, let test_disp own the display,
# LD_PRELOAD intercepts push_frame to feed NV12 from analog_view via a pipe.
#
# Usage:  sh /vendor/tinkerglass/current/scripts/g2_analog_testdisp.sh [freq_mhz]
# Stop:   touch /data/local/tmp/g2_analog_stop

set -e
FREQ="${1:-5804}"
MOD_DIR="/vendor/tinkerglass/current/mods/analog"
PIPE="/data/tinkerglass/run/analog/video.pipe"
STOP="/data/local/tmp/g2_analog_stop"
DISP_DIR="$MOD_DIR/g2disp"

cleanup() {
    echo "[g2_analog] restoring stock UI..."
    rm -f "$PIPE" "$STOP"
    kill "$AV_PID" 2>/dev/null
    kill "$TD_PID" 2>/dev/null
    wait "$AV_PID" 2>/dev/null
    wait "$TD_PID" 2>/dev/null
    start dji_media_server
    start dji_glasses
    start dji_arhome
    echo "[g2_analog] stock UI restored"
}
trap cleanup EXIT

rm -f "$PIPE" "$STOP"
mkfifo "$PIPE"
chmod 666 "$PIPE"

echo "[g2_analog] stopping compositor..."
stop dji_arhome 2>/dev/null || true
stop dji_glasses 2>/dev/null || true
stop dji_media_server 2>/dev/null || true
sleep 1

echo "[g2_analog] starting test_disp with LD_PRELOAD..."
LD_LIBRARY_PATH=/system/lib64 \
LD_PRELOAD="$DISP_DIR/g2_analog_feed.so" \
G2_ANALOG_PIPE="$PIPE" \
  /system/bin/test_disp -t "$DISP_DIR/g2_analog_disp.json" -s 1 -d "$DISP_DIR" &
TD_PID=$!
sleep 2

echo "[g2_analog] starting analog_view on freq ${FREQ}..."
"$MOD_DIR/bin/analog_view" -f "$FREQ" -p "$PIPE" &
AV_PID=$!

echo "[g2_analog] running (touch $STOP to exit)"
while [ ! -f "$STOP" ] && kill -0 "$AV_PID" 2>/dev/null; do
    sleep 2
done
