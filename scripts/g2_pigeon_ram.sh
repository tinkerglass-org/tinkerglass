#!/system/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Remote shell body for g2_pigeon_stage.sh. The Mac supplies stage and action.
# Use the same shell and pinned working directory for checking and writing.
set -eu
: "${stage:?}" "${action:?}"
fail_ram() { echo "RAM stage: $*" >&2; exit 1; }
[ "$(getprop ro.product.device)" = e3t_zv900 ] || fail_ram "wrong model"
pin_directory() {
    cd -P "$stage" && [ "$(pwd -P)" = "$stage" ] || fail_ram "missing or linked directory"
}
check_mounts() {
    count=0
    while read -r src path kind opts rest; do
        case "$path" in
            "$stage")
                [ "$src" = tmpfs ] && [ "$kind" = tmpfs ] || fail_ram "wrong filesystem"
                case ",$opts," in *,noexec,*|*,ro,*) fail_ram "incompatible mount flags" ;; esac
                case ",$opts," in *,rw,*) ;; *) fail_ram "not writable" ;; esac
                count=$((count + 1)) ;;
            "$stage"/*) fail_ram "nested filesystem" ;;
        esac
    done < /proc/mounts
    [ "$count" -le 1 ] || fail_ram "stacked mounts"
}
pin_directory
check_mounts
if [ "$action" = prepare ] && [ "$count" = 0 ]; then
    # Explicit opt-in only. Do not create a persistent directory or alter policy.
    mount -t tmpfs -o size=64m,mode=0755,nosuid,nodev tmpfs . || fail_ram "mount denied"
    pin_directory
    check_mounts
fi
[ "$count" = 1 ] || fail_ram "dedicated tmpfs missing"
[ "$(busybox stat -f -c %t .)" = 1021994 ] || fail_ram "working directory is not tmpfs"
[ -w . ] && [ -x . ] || fail_ram "directory access denied"
files="pigeon_iq_tx cp_volatile.img receiver.sha256 pigeon_ondevice.sh normal_volatile.img info_volatile.img die_probe pigeon_adb"
hash_files() {
    # Fixed list of basenames, one argument per file.
    # shellcheck disable=SC2086
    busybox sha256sum $files
}
safe_files() {
    for f in $files; do
        [ ! -L "$f" ] && [ -f "$f" ] && [ -s "$f" ] || fail_ram "missing or linked $f"
    done
    for f in die_probe pigeon_adb pigeon_iq_tx pigeon_ondevice.sh; do
        [ -x "$f" ] || fail_ram "not executable: $f"
    done
}
case "$action" in
    check|prepare) echo stage-checked ;;
    published)
        # exec-in can return before the device finishes checking the tar.
        tries=0
        while [ ! -s receiver.sha256 ] || [ -d .incoming ]; do
            [ "$tries" -lt 10 ] || fail_ram "no publication confirmation"
            tries=$((tries + 1))
            sleep 1
        done
        safe_files
        echo stage-published ;;
    verify) safe_files; hash_files ;;
    running) safe_files; /system/bin/sh ./pigeon_ondevice.sh --verify-running ;;
    empty|upload)
        listing=$(busybox ls -A .) || fail_ram "cannot list RAM stage"
        [ -z "$listing" ] || fail_ram "stage occupied, refusing to replace live or partial files"
        if [ "$action" = empty ]; then echo stage-checked; exit 0; fi
        : "${need:?}" "${expected:?}"
        free=$(busybox df -k . | busybox awk 'END {print $(NF-2)}')
        case "$free" in ''|*[!0-9]*) fail_ram "free space unknown" ;; esac
        [ "$free" -ge "$need" ] || fail_ram "insufficient space"
        # Concurrent uploads cannot both reserve this name. A partial upload
        # stays unpublished and blocks reuse until a clean boot.
        mkdir -m 700 .incoming || fail_ram "busy"
        (
            cd .incoming
            busybox tar -xf - || fail_ram "transfer interrupted"
            chmod 644 normal_volatile.img cp_volatile.img info_volatile.img receiver.sha256
            chmod 755 die_probe pigeon_adb pigeon_iq_tx pigeon_ondevice.sh
            safe_files
            sums=$(hash_files)
            [ "$sums" = "$expected" ] || fail_ram "incoming digest mismatch"
        )
        for f in $files; do
            [ "$f" = receiver.sha256 ] || mv ".incoming/$f" "$f"
        done
        mv .incoming/receiver.sha256 receiver.sha256
        rmdir .incoming
        echo stage-published ;;
    *) fail_ram "unknown action" ;;
esac
