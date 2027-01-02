#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# UI deployment by default. Only --check is read-only on the goggles.
set -euo pipefail
cd "$(dirname "$0")/.."
export TG_PLATFORM=zv900
serial=${TG_SERIAL:-${ANDROID_SERIAL:-}}
check_only=0
stage_pigeon=0
skip_pigeon=0

while [ "$#" -gt 0 ]; do
    case "$1" in
        --serial) [[ -n "${2:-}" && "$2" != -* ]] || { echo "Missing serial" >&2; exit 2; }
            serial=$2; shift 2 ;;
        --check) check_only=1; shift ;;
        --skip-pigeon) skip_pigeon=1; shift ;;
        --stage-pigeon) stage_pigeon=1; shift ;;
        --stage-first) echo "Use --stage-pigeon to request staging after the UI check." >&2; exit 2 ;;
        *) echo "Usage: scripts/g2_bench.sh [--serial SERIAL] [--check | --stage-pigeon | --skip-pigeon]" >&2; exit 2 ;;
    esac
done

if (( stage_pigeon && (skip_pigeon || check_only) )); then
    echo "--stage-pigeon conflicts with --check and --skip-pigeon." >&2
    exit 2
fi

# Restart the Mac server once, then pin the same USB transport through
# check, preview and commit. A G3 can advertise the same serial as a G2.
adb_bin=${ADB:-adb}
# macOS platform-tools 37 left this G2 offline with LIBADBUSB. Select
# libusb before starting the server, respecting an explicit backend choice.
if [ "$(uname -s)" = Darwin ]; then export ADB_LIBUSB=${ADB_LIBUSB:-1}; fi
"$adb_bin" kill-server
"$adb_bin" start-server
for attempt in {1..11}; do
    rows=$("$adb_bin" devices -l | awk -v want="$serial" '
      NR > 1 && NF >= 2 && (want ? $1 == want : $2 == "device") {
        id = ""
        for (i = 3; i <= NF; i++) if ($i ~ /^transport_id:[1-9][0-9]*$/) id = substr($i, 14)
        print $1, $2, id
      }')
    [[ "$rows" == *$'\n'* ]] && break
    [[ "$rows" == *" device "* ]] && break
    if [ "$attempt" -lt 11 ]; then sleep 1; fi
done
if [[ "$rows" == *$'\n'* ]] || ! [[ "$rows" =~ ^([^[:space:]]+)[[:space:]]device[[:space:]]([1-9][0-9]*)$ ]]; then
    echo "Need one unambiguous online G2 transport. Check the USB cable." >&2
    exit 2
fi
serial=${BASH_REMATCH[1]}
export TG_G2_TRANSPORT=${BASH_REMATCH[2]}

echo "G2 data can persist. The diagnostic alone cannot prove RAM storage or UI launch permission." >&2
if (( check_only )); then
    # Separate process and no return to the deployment path, even on success.
    exec node scripts/g2_home_check.mjs
fi
# The deployment preflight is a distinct CLI feature. Never substitute the
# read-only Home check when this checkout lacks the deployment command.
node bin/tg.js dev g2-check --serial "$serial"

# The same serial may identify a G3 after a reconnect.
device_adb() { "$adb_bin" -t "$TG_G2_TRANSPORT" "$@"; }
require_g2() {
    local model
    model=$(device_adb shell getprop ro.product.device | tr -d '\r') || return 1
    if [ "$model" != e3t_zv900 ]; then
        echo "G2 identity check failed on the selected transport." >&2
        return 1
    fi
}
require_g2

# Push the SELinux policy binary — enables runcon su:s0 → dji_glasses:s0
POLICY_SRC="$HOME/Developer/g2-firmware-archive/post-halo/blackbox-halo/halo/sepolicy_halo.bin"
POLICY_DST="/data/tinkerglass/sepolicy.bin"
if [ -f "$POLICY_SRC" ]; then
    device_adb shell "mkdir -p /data/tinkerglass" 2>/dev/null || true
    device_adb push "$POLICY_SRC" "$POLICY_DST" >/dev/null
    echo "SELinux policy staged at $POLICY_DST ($(stat -f%z "$POLICY_SRC" 2>/dev/null || wc -c < "$POLICY_SRC") bytes)"
else
    echo "WARNING: SELinux policy not found at $POLICY_SRC"
    echo "runcon to dji_glasses:s0 may fail without it."
fi

# The CLI repeats its permission and storage checks before each connection.
# A failed install must never trigger an implicit undo or a less strict retry.
push=(dev push --adb --serial "$serial" --require-ram-data)
plan=$(node bin/tg.js --json "${push[@]}" --preview analog | node -e '
    const lines = require("node:fs").readFileSync(0, "utf8").trim().split(/\r?\n/);
    const last = lines.at(-1);
    const plan = last ? JSON.parse(last) : null;
    if (plan?.ok !== true || plan.preview !== true || !/^[0-9a-f]{64}$/.test(plan.confirm)) {
        console.error("No verified install plan. Stopping before commit.");
        process.exit(1);
    }
    process.stdout.write(plan.confirm);
')
node bin/tg.js "${push[@]}" --confirm="$plan" analog

# Generate settings, menu and manifests from bundle.json if the CLI didn't.
# The CLI's makePlan() normally creates these, but a flaky ADB connection or
# manual deployment can leave the version directory without them.
require_g2
version_dir=$(device_adb shell 'cat /data/tinkerglass/ram_vendor/current 2>/dev/null' | tr -d '\r\n')
if [ -n "$version_dir" ]; then
    [[ "$version_dir" =~ ^[a-zA-Z0-9][a-zA-Z0-9._+-]*$ ]] || { echo "Invalid version directory." >&2; exit 1; }
    remote_vdir="/data/tinkerglass/ram_vendor/$version_dir"
    has_manifests=$(device_adb shell "ls $remote_vdir/manifests/*.json 2>/dev/null | wc -l" | tr -d '\r\n')
    if [ "${has_manifests:-0}" -lt 2 ]; then
        echo "=== Generating settings, menu and manifests ==="
        tmpdir=$(mktemp -d)
        # bundle.json lives at the zip root, not in the version dir on device.
        # Try to find it from the latest build zip.
        latest_zip=
        for candidate in out/tinkerglass-*-zv900.zip; do
            if [ -f "$candidate" ] && [ "$candidate" -nt "$latest_zip" ]; then latest_zip=$candidate; fi
        done
        if [ -n "$latest_zip" ]; then
            unzip -qo "$latest_zip" bundle.json -d "$tmpdir" 2>/dev/null
        fi
        # Fallback: try pulling from device (if previously pushed)
        if [ ! -f "$tmpdir/bundle.json" ]; then
            device_adb pull "$remote_vdir/bundle.json" "$tmpdir/bundle.json" 2>/dev/null || true
        fi
        if [ -f "$tmpdir/bundle.json" ]; then
            mkdir -p "$tmpdir/out"
            python3 scripts/g2_generate_meta.py "$tmpdir/bundle.json" "$tmpdir/out"
            device_adb push "$tmpdir/out/settings" "$remote_vdir/settings" >/dev/null
            device_adb push "$tmpdir/out/menu" "$remote_vdir/menu" >/dev/null
            device_adb shell "mkdir -p $remote_vdir/manifests" 2>/dev/null
            manifests=("$tmpdir/out/manifests/"*.json)
            for mf in "${manifests[@]}"; do
                device_adb push "$mf" "$remote_vdir/manifests/$(basename "$mf")" >/dev/null
            done
            # Keep bundle.json on device for future runs
            device_adb push "$tmpdir/bundle.json" "$remote_vdir/bundle.json" >/dev/null 2>&1 || true
            echo "Settings + ${#manifests[@]} manifests pushed."
        else
            echo "WARNING: bundle.json not found — TG console may not work."
        fi
        rm -rf "$tmpdir"
    fi
fi

echo "=== Results ==="
echo "UI: PASSED (TinkerGlass passed its health check)"
echo "Reception: UNTESTED"
if (( !stage_pigeon )); then
    echo "Radio: SKIPPED (UI only)"
    exit 0
fi

stage_helper="$PWD/scripts/g2_pigeon_stage.sh"
if [ ! -f "$stage_helper" ]; then
    echo "Radio: UNAVAILABLE (missing scripts/g2_pigeon_stage.sh)" >&2
    exit 1
fi

# Check the runtime inputs independently. A helper can exit zero without
# installing a complete set. File presence alone cannot identify a running image.
verify_stage() {
    local stage
    stage=$(node -p 'require("./contract/device.json").paths.pigeon_stage') || return 1
    [[ "$stage" =~ ^/data/[a-zA-Z0-9_/-]+$ ]] || return 1
    require_g2 || return 1
    device_adb shell "cd '$stage' && [ \"\$(pwd -P)\" = '$stage' ] || exit 1
        grep -q '^tmpfs $stage tmpfs ' /proc/mounts || exit 1
        for f in normal_volatile.img cp_volatile.img info_volatile.img die_probe pigeon_adb pigeon_iq_tx pigeon_ondevice.sh receiver.sha256; do
            [ -f \"\$f\" ] && [ -s \"\$f\" ] && [ ! -L \"\$f\" ] || exit 1
        done
        [ -x die_probe ] && [ -x pigeon_adb ] && [ -x pigeon_iq_tx ] && [ -x pigeon_ondevice.sh ] &&
        echo tg-pigeon-stage-checked" | tr -d '\r' | grep -x 'tg-pigeon-stage-checked' >/dev/null
}

require_g2
if bash "$stage_helper" --freq "${TG_FREQ:-5658}" --serial "$serial" \
    --vendor-dir "${TG_PIGEON_VENDOR_DIR:-$HOME/Developer/g2-firmware-archive/pull/vendor/modem_firmware/pigeon/pigeon}"; then
    if ! verify_stage; then
        echo "Radio: UNVERIFIED (G2 transport, tmpfs or artifact check failed)" >&2
        exit 1
    fi
    echo "Radio: STAGED (required files present on tmpfs, boot untested)"
else
    rc=$?
    echo "Radio: FAILED (staging helper exit $rc)" >&2
    exit "$rc"
fi
