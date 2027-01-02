#!/usr/bin/env bash
# g2_pigeon_stage.sh — Build volatile Pigeon images + push all artifacts to G2.
# --check-ram reads only. --prepare-ram requests a temporary mount over
# an existing directory and exits. Stage separately, adding --rows for PRW1.
# The default sender remains raw FM. Both modes require an empty RAM mount.
# Usage:
#   ./scripts/g2_pigeon_stage.sh --vendor-dir ~/Developer/g2-firmware-archive/pull/vendor/modem_firmware/pigeon/pigeon
#   ./scripts/g2_pigeon_stage.sh --freq 5658 --serial 987654321ABCDEF --vendor-dir ...
#   ./scripts/g2_pigeon_stage.sh --verify          # compare RAM files with the last local receipt
#   ./scripts/g2_pigeon_stage.sh --verify-running  # also check the live sender and boot record
#
# Safety: never touches /system /vendor bootloader OTP efuse RPMB. Only writes
# to /data/tinkerglass/pigeon/ (tmpfs).
#
# SPDX-License-Identifier: AGPL-3.0-or-later
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PRODUCT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=scripts/g2_pigeon_stock.sh
source "$SCRIPT_DIR/g2_pigeon_stock.sh"
ODJI_DIR="$PRODUCT_DIR/../sources/repos/opendji"
BENCH="$PRODUCT_DIR/out/g2-bench"
PIGEON_TOOLS="$ODJI_DIR/tools/pigeon"
OGS_DIR="$PRODUCT_DIR/../sources/repos/dji-firmware-tools"
ADB="${ADB:-adb}"
SERIAL="${TG_SERIAL:-}"
FREQ_MHZ="${TG_FREQ:-5658}"
RECEIPT="$BENCH/last-stage.sha256"
STAGE_DEVICE="/data/tinkerglass/pigeon"
VENDOR_DIR="${TG_PIGEON_VENDOR_DIR:-}"
# Limit the size of the remote command for older ADB transports.
RAM_BODY=$(sed -e '/^[[:space:]]*#/d' -e 's/^[[:space:]]*//' "$SCRIPT_DIR/g2_pigeon_ram.sh")
[ -n "$RAM_BODY" ] || exit 1
MODE="stage"
ROWS=0
mode() {
    [ "$MODE" = stage ] || { echo "Choose one staging action." >&2; exit 2; }
    MODE="$1"
}
LOCK_5G8="--lock-5g8-search"

adb_cmd() {
    local args=("$ADB")
    [ -n "$SERIAL" ] && args+=("-s" "$SERIAL")
    args+=("$@")
    "${args[@]}"
}
adb_sh() { adb_cmd shell "$@"; }

while [ $# -gt 0 ]; do
    case "$1" in
        --check-ram) mode check; shift ;;
        --prepare-ram) mode prepare; shift ;;
        --rows) ROWS=1; shift ;;
        --verify) mode verify; shift ;;
        --verify-running) mode running; shift ;;
        --freq)        FREQ_MHZ="$2"; shift 2 ;;
        --serial)      SERIAL="$2"; shift 2 ;;
        --vendor-dir)  VENDOR_DIR="$2"; shift 2 ;;
        --lock-5g8)    LOCK_5G8="--lock-5g8-search"; shift ;;
        --no-lock-5g8) LOCK_5G8=""; shift ;;
        *) echo "Usage: $0 --vendor-dir <path> [--freq MHz] [--serial SERIAL] [--lock-5g8|--no-lock-5g8] [--rows] [--check-ram|--prepare-ram|--verify|--verify-running]" >&2; exit 1 ;;
    esac
done

# G2 build 39158 has legacy adbd. Its shell only supports a PTY, which
# can alter binary input. Never retry a partially completed upload.
features=$(adb_cmd features) || { echo "Cannot query ADB transport." >&2; exit 1; }
shell_v2=0
if grep -qx shell_v2 <<<"$features"; then shell_v2=1; fi
ram_action() {
    local body="stage='$STAGE_DEVICE'
action='$1'
${2:-}
$RAM_BODY"
    if (( shell_v2 )); then
        adb_cmd shell -T "$body" | tr -d '\r'
    elif [ "$1" = upload ]; then
        # The legacy input channel carries no reply. Confirm publication
        # independently, then verify all eight hashes against the Mac.
        adb_cmd exec-in "$body" || return 1
        ram_action published </dev/null
    else
        adb_cmd exec-out "$body" | tr -d '\r'
    fi
}
check_stage_or_stop() {
    local marker
    marker=$(ram_action "$1" </dev/null) && [ "$marker" = stage-checked ] || {
        echo "ERROR: cannot verify dedicated RAM stage. Stopping." >&2
        exit 1
    }
}
if [ "$MODE" = check ] || [ "$MODE" = prepare ]; then
    check_stage_or_stop "$MODE"
    # Some builds isolate each ADB shell in a different mount namespace.
    if [ "$MODE" = prepare ]; then check_stage_or_stop check; fi
    echo "G2 RAM stage mounted in the ADB shell. Runtime access unverified."
    exit 0
fi

verify_files() {
    local expected actual
    [ -s "$1" ] || { echo "Missing Mac staging receipt: $1" >&2; exit 1; }
    expected=$(cat "$1")
    actual=$(ram_action verify </dev/null)
    if (( ROWS )); then
        python3 -I "$SCRIPT_DIR/g2_pigeon_pair.py" --verify-rows-receipt "$1"
    fi
    if [ "$actual" != "$expected" ]; then
        echo "Stage differs from the local build or SHA-256 unavailable. Running identity unknown." >&2
        exit 1
    fi
    echo "Eight RAM files match the local build. Active Pigeon firmware unverified."
}

if [ "$MODE" != "stage" ]; then
    stock=$(g2_stock_identity) || { echo "Unable to verify current stock set." >&2; exit 1; }
    if [ ! -s "$RECEIPT.stock" ] || [ "$stock" != "$(cat "$RECEIPT.stock")" ]; then
        echo "No matching stock build receipt. Restage with verified inputs." >&2
        exit 1
    fi
    verify_files "$RECEIPT"
    if [ "$MODE" = running ]; then
        reply=$(ram_action running </dev/null)
        printf '%s\n' "$reply"
        [[ "${reply##*$'\n'}" = PIGEON_SENDER_MATCH ]] || exit 1
    fi
    exit 0
fi
check_stage_or_stop empty

# Require vendor-dir for staging
if [ -z "$VENDOR_DIR" ]; then
    echo "ERROR: --vendor-dir is required (path to stock pigeon firmware: normal.img, cp.img, info.img)" >&2
    exit 1
fi
stock=$(g2_check_stock "$VENDOR_DIR") || exit 1

# Always rebuild die-side tools to prevent stale binaries after branch changes
SDR_DIR=$(bash "$SCRIPT_DIR/g2_pigeon_build.sh")
SENDER="$SDR_DIR/pigeon_iq_tx"
if (( ROWS )); then
    OPENDJI_SDR="$SDR_DIR" bash "$SCRIPT_DIR/g2_build_row_sender.sh" "$SDR_DIR"
    SENDER="$SDR_DIR/pigeon_iq_tx_rows"
fi
DIE_USB_DIR="$SDR_DIR/die-usb"
OUT_IMGS="$SDR_DIR/images"
[ -f "$DIE_USB_DIR/die_probe" ] || { echo "ERROR: die_probe not built" >&2; exit 1; }

echo "=== G2 Pigeon Staging ==="
echo "freq=${FREQ_MHZ} MHz  vendor=$VENDOR_DIR"

# Step 1: Build volatile plaintext images
echo "[1/4] Building volatile plaintext images (freq=${FREQ_MHZ} MHz)..."
mkdir -p "$OUT_IMGS"
uv run --with cryptography python3 "$PIGEON_TOOLS/pigeon_patch_analog.py" \
    --vendor-dir "$VENDOR_DIR" \
    --ogs-path "$OGS_DIR" \
    --hook-bin "$SDR_DIR/pigeon_rta7_hook.bin" \
    --freq "$FREQ_MHZ" \
    --out-dir "$OUT_IMGS" \
    $LOCK_5G8

for f in normal_adb_plain.img cp_analog_plain.img info_plain.img; do
    [ -f "$OUT_IMGS/$f" ] || { echo "ERROR: $OUT_IMGS/$f not produced" >&2; exit 1; }
done

pair=("$SDR_DIR" --cp "$OUT_IMGS/cp_analog_plain.img" --receipt)
if (( ROWS )); then pair+=(--rows); fi
python3 -I "$SCRIPT_DIR/g2_pigeon_pair.py" "${pair[@]}" > "$OUT_IMGS/receiver.sha256"
# Keep an independent copy on the Mac. Compare against device reads, never a receipt read back from the device.
{
    cat "$OUT_IMGS/receiver.sha256"
    for entry in "$OUT_IMGS/receiver.sha256" "$SCRIPT_DIR/g2_pigeon_ondevice.sh" "$OUT_IMGS/normal_adb_plain.img" "$OUT_IMGS/info_plain.img" "$DIE_USB_DIR/die_probe" "$SDR_DIR/pigeon_adb"; do
        name=${entry##*/}
        case "$name" in
            g2_pigeon_ondevice.sh) name=pigeon_ondevice.sh ;;
            normal_adb_plain.img) name=normal_volatile.img ;;
            info_plain.img) name=info_volatile.img ;;
        esac
        hash=$(shasum -a 256 "$entry")
        printf '%s  %s\n' "${hash%% *}" "$name"
    done
} > "$OUT_IMGS/stage.sha256"

echo "[2/4] Packing the eight reviewed files..."
payload="$OUT_IMGS/payload"
mkdir "$payload"
cp "$OUT_IMGS/normal_adb_plain.img" "$payload/normal_volatile.img"
cp "$OUT_IMGS/cp_analog_plain.img" "$payload/cp_volatile.img"
cp "$OUT_IMGS/info_plain.img" "$payload/info_volatile.img"
cp "$DIE_USB_DIR/die_probe" "$SDR_DIR/pigeon_adb" "$OUT_IMGS/receiver.sha256" "$payload/"
cp "$SENDER" "$payload/pigeon_iq_tx"
cp "$SCRIPT_DIR/g2_pigeon_ondevice.sh" "$payload/pigeon_ondevice.sh"
archive="$OUT_IMGS/stage.tar"
(cd "$payload" && COPYFILE_DISABLE=1 tar --format=ustar -cf "$archive" ./*)
need=$(( $(wc -c < "$archive") / 1024 + 1024 ))
expected=$(cat "$OUT_IMGS/stage.sha256")
[[ "$expected" != *"'"* ]] || exit 1
echo "[3/4] Rechecking G2 stock and streaming into verified RAM..."
g2_check_stock "$VENDOR_DIR" "$stock" >/dev/null || exit 1
reply=$(ram_action upload "need=$need
expected='$expected'" < "$archive")
[ "$reply" = stage-published ] || { echo "No RAM publication confirmation." >&2; exit 1; }

# Step 4: Verify
echo "[4/4] Verifying staged artifacts..."
verify_files "$OUT_IMGS/stage.sha256"
cp "$OUT_IMGS/stage.sha256" "$OUT_IMGS/verified.sha256"
printf '%s\n' "$stock" >"$OUT_IMGS/stock.sha256"
mv "$OUT_IMGS/verified.sha256" "$RECEIPT"
mv "$OUT_IMGS/stock.sha256" "$RECEIPT.stock"
