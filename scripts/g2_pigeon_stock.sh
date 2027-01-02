# SPDX-License-Identifier: AGPL-3.0-or-later
# Sourced by Mac launchers. Only read the connected G2's stock files.
g2_stock_identity() {
    local reply
    reply=$(adb_sh 'test "$(getprop ro.product.device)" = e3t_zv900 &&
        cd /vendor/modem_firmware/pigeon &&
        getprop ro.build.version.incremental &&
        busybox sha256sum normal.img cp.img info.img' | tr -d '\r') || return 1
    # No missing, repeated or reordered entries, even on transports that lose exit status.
    printf '%s\n' "$reply" | awk '
        NR == 1 { if ($0 !~ /^[0-9]+$/) exit 1; print; next }
        { name = NR == 2 ? "normal.img" : NR == 3 ? "cp.img" : "info.img"
          if (NF != 2 || length($1) != 64 || $1 !~ /^[0-9a-f]+$/ || $2 != name) exit 1
          print $1, $2 }
        END { if (NR != 4) exit 1 }'
}

g2_check_stock() {
    local dir="$1" item actual expected
    for item in normal.img cp.img info.img; do
        if [ ! -f "$dir/$item" ] || [ -L "$dir/$item" ]; then
            echo "Missing or linked stock input: $item" >&2
            return 1
        fi
    done
    expected=$(cd "$dir" && shasum -a 256 normal.img cp.img info.img | awk '{print $1, $2}') || return 1
    actual=$(g2_stock_identity) || { echo "Cannot verify G2 build and all three stock files." >&2; return 1; }
    if [ "$(printf '%s\n' "$actual" | tail -n +2)" != "$expected" ] ||
       { [ -n "${2:-}" ] && [ "$actual" != "$2" ]; }; then
        echo "G2 stock input mismatch or device changed. Select matching stock files with TG_PIGEON_VENDOR_DIR." >&2
        return 1
    fi
    printf '%s\n' "$actual"
}
