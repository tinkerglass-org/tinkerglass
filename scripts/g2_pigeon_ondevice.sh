#!/system/bin/sh
# g2_pigeon_ondevice.sh — On-device Pigeon die analog bringup for DJI Goggles 2.
# Runs entirely on the goggles (no Mac). Called by capture_pigeon.c's radio_load()
# or manually from adb shell.
#
# Pre-requisites (staged per boot via g2_pigeon_stage.sh):
#   /data/tinkerglass/pigeon/die_probe          (BootROM USB loader)
#   /data/tinkerglass/pigeon/normal_volatile.img (patched plaintext)
#   /data/tinkerglass/pigeon/cp_volatile.img     (patched plaintext + RTA7 hook)
#   /data/tinkerglass/pigeon/info_volatile.img   (plaintext)
#   /data/tinkerglass/pigeon/pigeon_adb          (die ADB client)
#   /data/tinkerglass/pigeon/pigeon_iq_tx        (IQ ring transmitter)
#
# Safety: volatile LK mode-0 (no modem-pub_key), never touches /system /vendor
# bootloader OTP efuse RPMB. Power cycle = stock. Stage in tmpfs only.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
set -eu

STAGE="/data/tinkerglass/pigeon"
BOOTAREA="/vendor/modem_firmware/pigeon/bootarea.img"

# G2 firmware has binaries at /system/bin/bin/ (extra nesting)
if [ -x /system/bin/bin/fastboot ]; then
    FASTBOOT=/system/bin/bin/fastboot
elif [ -x /system/bin/fastboot ]; then
    FASTBOOT=/system/bin/fastboot
else
    FASTBOOT=$(which fastboot 2>/dev/null || echo /system/bin/bin/fastboot)
fi
DIE_PROBE="$STAGE/die_probe"
PIGEON_ADB="$STAGE/pigeon_adb"
PIGEON_IQ="$STAGE/pigeon_iq_tx"
HALVES="${TG_ANALOG_PIGEON_HALVES:-600}"
FREQ="${TG_ANALOG_PIGEON_MHZ:-5658}"

log() { echo "[pigeon] $*"; }

device=$(getprop ro.product.device)
if [ "$device" != "e3t_zv900" ]; then
    log "ERROR: device='$device', expected e3t_zv900. Refusing."
    exit 1
fi

# Both stock and analog enumerate as 5002. Let the stock agent see BootROM
# once, then verify that its firmware has exposed the stock interface.
if [ "${1:-}" = "--restore" ]; then
    if grep -q "^tmpfs $STAGE tmpfs " /proc/mounts; then
        rm -f "$STAGE/pigeon_nf.ready" "$STAGE/pigeon_nf.req"
    fi
    if [ "$(getprop init.svc.dji_sdrs_agent)" = stopped ] &&
       [ "$(cat /sys/bus/usb/devices/2-1:1.6/bInterfaceSubClass 2>/dev/null || true)" = 42 ]; then
        log "Returning analog Pigeon to BootROM"
        echo 0 > /sys/class/gpio/gpio0/value
        sleep 0.2
        echo 1 > /sys/class/gpio/gpio0/value
    fi
    setprop dji.sdrs_agent_service 1
    for _ in $(seq 1 25); do
        sleep 1
        if [ "$(getprop init.svc.dji_sdrs_agent)" = running ] &&
           [ "$(cat /sys/bus/usb/devices/2-1/idVendor 2>/dev/null || true)" = 2ca3 ] &&
           [ "$(cat /sys/bus/usb/devices/2-1/idProduct 2>/dev/null || true)" = 5002 ] &&
           [ "$(cat /sys/bus/usb/devices/2-1:1.6/bInterfaceSubClass 2>/dev/null || true)" = 43 ]; then
            log "DJI radio service and stock USB interface restored"
            exit 0
        fi
    done
    log "Stock radio did not return within 25 seconds"
    exit 10
fi
case "${1:-}" in ""|--sender-only|--tune|--verify-nf|--verify-running) ;; *) exit 2 ;; esac

grep -q "^tmpfs $STAGE tmpfs " /proc/mounts || { log "RAM stage missing"; exit 11; }

# The two files live on different Linux systems. ADB must explicitly forward
# the request to Pigeon. The host's own adb sees the die as "pigeon" (transport_id 1)
# after a successful boot. pigeon_adb (raw USB) is unreliable; use standard adb.
die() { /system/bin/adb -s pigeon shell "$1"; }
# Compare the executable the kernel has mapped, even if the name on disk changed.
check_sender() {
    wanted=$(busybox sha256sum "$PIGEON_IQ" | cut -d ' ' -f1)
    [ "${#wanted}" = 64 ] || return 1
    # The Pigeon shell resolves the PID and the executable.
    # shellcheck disable=SC2016
    running=$(die '
        p=$(cat /tmp/iq.pid) || exit 1
        case "$p" in ""|*[!0-9]*) exit 1 ;; esac
        exe=/proc/$p/exe
        [ "$(busybox readlink "$exe")" = /tmp/pigeon_iq_tx ] || exit 1
        hash=$(busybox sha256sum "$exe") || exit 1
        [ "$(cat /tmp/iq.pid)" = "$p" ] && [ "$(busybox readlink "$exe")" = /tmp/pigeon_iq_tx ] &&
            echo "sender=${hash%% *}"
    ' | tr -d '\r')
    [ "$running" = "sender=$wanted" ]
}

check_pair() {
    [ -f "$STAGE/receiver.sha256" ] && [ ! -L "$STAGE/receiver.sha256" ] || return 1
    sums=$(cd "$STAGE" && busybox sha256sum pigeon_iq_tx cp_volatile.img) || return 1
    [ -n "$sums" ] && [ "$sums" = "$(cat "$STAGE/receiver.sha256")" ]
}

if [ "${1:-}" = "--verify-running" ]; then
    if ! check_pair || ! check_sender; then log "Sender or receiver receipt mismatch"; exit 12; fi
    [ "$sums" = "$(cat "$STAGE/pigeon_nf.ready")" ] || { log "No matching full-launch record"; exit 12; }
    log "Sender SHA-256 matches. Full-launch record matches staged CP. Active CP not directly measured."
    echo PIGEON_SENDER_MATCH
    exit 0
fi

request_nf() {
    nf=$1
    case "$nf" in [2][0-9][0-9][0-9]) ;; *) return 1 ;; esac
    [ "$nf" -ge 2284 ] && [ "$nf" -le 2783 ] || return 1
    req="$STAGE/pigeon_nf.req"
    printf '%s\n' "$nf" > "$req.next" && mv "$req.next" "$req" || return 1
    value=$(cat "$req") || return 1
    [ "$value" = "$nf" ] || return 1
    die "echo $value >/tmp/pigeon_nf.next && mv /tmp/pigeon_nf.next /tmp/pigeon_nf && cat /tmp/pigeon_nf" |
        tr -d '\r' | grep -qx "$nf" || return 1
    log "NF $nf delivered to Pigeon; check sync for RF lock"
}

# The new sender applies the initial NF before the first USB write and
# truncates its log at launch. File readback alone says nothing about the
# mailbox. Check the most recent reply, including timeout and fault reports.
nf_applied() {
    requested=$1
    reply=$(die 'busybox grep set_nf /tmp/iq_tx.log | busybox tail -n 1' | tr -d '\r') || return 1
    [ "$reply" = "[pigeon_iq_tx] set_nf=$requested faults=0 mb9=$requested" ]
}

# A retune can take a whole 600-half chunk (~3.46 s at 4 MB/s). The
# host keeps draining USB during this check. Never accept file delivery
# alone, an old matching line followed by a fault, or a different request.
if [ "${1:-}" = "--verify-nf" ]; then
    [ "$#" -eq 2 ] && [ -f "$STAGE/pigeon_nf.ready" ] || exit 12
    case "$2" in 2[0-9][0-9][0-9]) ;; *) exit 2 ;; esac
    [ "$2" -ge 2284 ] && [ "$2" -le 2783 ] || exit 2
    for delay in 0 1 1 1 1 1 1; do
        if [ "$delay" = 1 ]; then sleep 1; fi
        [ "$(cat "$STAGE/pigeon_nf.req")" = "$2" ] || exit 9
        if nf_applied "$2"; then
            log "Sender acknowledged NF $2. Video sync still required."
            exit 0
        fi
    done
    log "No matching sender reply for NF $2"
    exit 9
fi

# This command must never fall through to reset or sender installation.
if [ "${1:-}" = "--tune" ]; then
    [ "$#" -eq 2 ] && [ -f "$STAGE/pigeon_nf.ready" ] || exit 12
    d=/sys/bus/usb/devices/2-1
    iface="$d:1.6"
    # Stop the DJI agent if it restarted since bringup
    if [ "$(getprop init.svc.dji_sdrs_agent)" != stopped ]; then
        log "Tune: stopping dji_sdrs_agent"
        setprop dji.sdrs_agent_service 0
        sleep 2
        [ "$(getprop init.svc.dji_sdrs_agent)" = stopped ] || { log "Tune: agent did not stop"; exit 7; }
    fi
    [ "$(cat "$d/idVendor" 2>/dev/null)" = 2ca3 ] &&
        [ "$(cat "$d/idProduct" 2>/dev/null)" = 5002 ] &&
        [ "$(cat "$iface/bInterfaceClass" 2>/dev/null)" = ff ] &&
        [ "$(cat "$iface/bInterfaceSubClass" 2>/dev/null)" = 42 ] &&
        [ "$(cat "$iface/bInterfaceProtocol" 2>/dev/null)" = 01 ] &&
        [ -d "$iface/ep_06" ] && [ -d "$iface/ep_87" ] || exit 7
    PIGEON_NODE=$(printf '/dev/bus/usb/%03d/%03d' "$(cat "$d/busnum")" "$(cat "$d/devnum")")
    request_nf "$2" || exit 9
    exit 0
fi
case "$FREQ" in 5[0-9][0-9][0-9]) ;; *) exit 2 ;; esac
[ "$FREQ" -ge 5470 ] && [ "$FREQ" -le 5969 ] || exit 2
check_pair || { log "Unverified receiver files. Restage from Mac."; exit 12; }
rm -f "$STAGE/pigeon_nf.ready"

# Normal image: MUST be the ADB-patched volatile version. Stock normal.img does
# NOT have the ADB interface 6 patch (setup_usb.sh), so the die boots with
# subclass 43 instead of 42, and pigeon_adb cannot connect. This was the root
# cause of "pigeon_adb: recv timeout/error" failures.
NORMAL_IMG="$STAGE/normal_volatile.img"
if [ ! -f "$NORMAL_IMG" ]; then
    log "ERROR: $NORMAL_IMG missing. Run g2_pigeon_stage.sh from Mac first."
    log "Stock normal.img does NOT work — it lacks the ADB interface 6 patch."
    exit 2
fi
# Info image: prefer volatile, fall back to stock.
INFO_IMG="$STAGE/info_volatile.img"
if [ ! -f "$INFO_IMG" ]; then
    INFO_IMG="/vendor/modem_firmware/pigeon/info.img"
    log "Using stock info.img (no volatile staged)"
fi

# Verify required files exist
for f in "$DIE_PROBE" "$NORMAL_IMG" "$STAGE/cp_volatile.img" "$INFO_IMG"; do
    if [ ! -f "$f" ]; then
        log "ERROR: missing $f — run g2_pigeon_stage.sh from Mac first."
        exit 2
    fi
done

case "$HALVES" in ''|*[!0-9]*) exit 2;; esac
[ "$HALVES" -ge 32 ] && [ "$HALVES" -le 600 ] || exit 2
[ -x "$PIGEON_ADB" ] && [ -s "$PIGEON_IQ" ] || exit 2

# Bench mode attaches to an existing Linux die without resetting or loading LK.
if [ "${1:-}" != "--sender-only" ]; then
log "Starting Pigeon analog bringup (freq=${FREQ} MHz)..."

# Step 1: Stop dji_sdrs_agent and reset Pigeon die to BootROM
log "[1/5] Stopping dji_sdrs_agent + pulsing gpio0 -> BootROM..."
setprop dji.sdrs_agent_service 0
sleep 1
[ "$(getprop init.svc.dji_sdrs_agent)" = stopped ] || { log "DJI agent still active"; exit 3; }

echo 0 > /sys/class/gpio/export 2>/dev/null || true
echo out > /sys/class/gpio/gpio0/direction
echo 0 > /sys/class/gpio/gpio0/value
sleep 1
echo 1 > /sys/class/gpio/gpio0/value

# Wait for BootROM (2ca3:0040)
log "[2/5] Waiting for BootROM (2ca3:0040)..."
BR_NODE=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
    sleep 1
    for d in /sys/bus/usb/devices/*; do
        [ -f "$d/idVendor" ] || continue
        v=$(cat "$d/idVendor" 2>/dev/null)
        p=$(cat "$d/idProduct" 2>/dev/null)
        if [ "$v" = "2ca3" ] && [ "$p" = "0040" ]; then
            b=$(cat "$d/busnum")
            n=$(cat "$d/devnum")
            BR_NODE=$(printf '/dev/bus/usb/%03d/%03d' "$b" "$n")
            break 2
        fi
    done
done
if [ -z "$BR_NODE" ]; then
    log "ERROR: BootROM (2ca3:0040) not found after 10s. Re-enabling agent."
    setprop dji.sdrs_agent_service 1
    exit 3
fi
log "  BootROM at $BR_NODE"

# Step 3: brload bootarea.img -> LK (18d1:d00d)
log "[3/5] brload bootarea.img -> LK..."
DIE_PROBE_ALLOW_SEND=1 $DIE_PROBE "$BR_NODE" brload "$BOOTAREA" || {
    log "ERROR: brload failed. Re-enabling agent."
    setprop dji.sdrs_agent_service 1
    exit 4
}

# Wait for LK (18d1:d00d)
LK_NODE=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
    sleep 1
    for d in /sys/bus/usb/devices/*; do
        [ -f "$d/idVendor" ] || continue
        v=$(cat "$d/idVendor" 2>/dev/null)
        p=$(cat "$d/idProduct" 2>/dev/null)
        if [ "$v" = "18d1" ] && [ "$p" = "d00d" ]; then
            b=$(cat "$d/busnum")
            n=$(cat "$d/devnum")
            LK_NODE=$(printf '/dev/bus/usb/%03d/%03d' "$b" "$n")
            break 2
        fi
    done
done
if [ -z "$LK_NODE" ]; then
    log "ERROR: LK (18d1:d00d) not found. Re-enabling agent."
    setprop dji.sdrs_agent_service 1
    exit 5
fi
log "  LK at $LK_NODE"

# Step 4: Volatile fastboot flash (6 DDR partitions, NO modem-pub_key)
log "[4/5] Volatile fastboot flash (6 partitions, NO modem-pub_key)..."
$FASTBOOT flash modem-share_info "$INFO_IMG"
$FASTBOOT flash modem-rta7_nvram /cali/sdr/nvram/rta7_nvram_r2.bin
$FASTBOOT flash modem-rf_nvram /cali/sdr/nvram/rf_nvram.bin
$FASTBOOT flash modem-amt /cali/sdr/nvram/amt.bin
$FASTBOOT flash modem-package "$STAGE/cp_volatile.img"
# modem-normal boots Linux on the die — may disconnect fastboot
$FASTBOOT flash modem-normal "$NORMAL_IMG" || true
sleep 2
# Try fastboot reboot first (OpenDJI approach), then continue, then wait for auto-boot
$FASTBOOT reboot 2>/dev/null && log "fastboot reboot sent" || {
    sleep 3
    for _ in 1 2 3 4 5 6 7 8 9 10; do
        for d in /sys/bus/usb/devices/*; do
            [ "$(cat "$d/idProduct" 2>/dev/null)" = "d00d" ] && {
                $FASTBOOT continue 2>/dev/null && log "fastboot continue sent" || true
                break 2
            }
        done
        sleep 2
    done
}

# Wait for Pigeon Linux (2ca3:5002)
fi

log "[5/5] Waiting for Pigeon Linux (2ca3:5002)..."
PIGEON_NODE=""
for _ in $(seq 1 60); do
    sleep 1
    for d in /sys/bus/usb/devices/*; do
        [ -f "$d/idVendor" ] || continue
        v=$(cat "$d/idVendor" 2>/dev/null)
        p=$(cat "$d/idProduct" 2>/dev/null)
        if [ "$v" = "2ca3" ] && [ "$p" = "5002" ]; then
            b=$(cat "$d/busnum")
            n=$(cat "$d/devnum")
            PIGEON_NODE=$(printf '/dev/bus/usb/%03d/%03d' "$b" "$n")
            break 2
        fi
    done
done
if [ -z "$PIGEON_NODE" ]; then
    log "ERROR: Pigeon (2ca3:5002) not found after 60s."
    if [ "${1:-}" != "--sender-only" ]; then setprop dji.sdrs_agent_service 1; fi
    exit 6
fi
log "  Pigeon online at $PIGEON_NODE"

# Wait for die's adbd to start and USB gadget to settle. Without this delay,
# pigeon_adb gets "recv timeout/error" because the ADB functionfs endpoint
# is registered but adbd hasn't opened it yet.
log "  Waiting for die adbd to start..."
sleep 8

# Re-read the devnode — the die may have re-enumerated during boot settling
PIGEON_NODE=""
for d in /sys/bus/usb/devices/*; do
    [ -f "$d/idVendor" ] || continue
    v=$(cat "$d/idVendor" 2>/dev/null)
    p=$(cat "$d/idProduct" 2>/dev/null)
    if [ "$v" = "2ca3" ] && [ "$p" = "5002" ]; then
        b=$(cat "$d/busnum")
        n=$(cat "$d/devnum")
        PIGEON_NODE=$(printf '/dev/bus/usb/%03d/%03d' "$b" "$n")
        break
    fi
done
if [ -z "$PIGEON_NODE" ]; then
    log "ERROR: die disappeared during adbd wait"
    exit 6
fi
log "  Die devnode refreshed: $PIGEON_NODE"

iface="$d/$(basename "$d"):1.6"
# Diagnostic: show interface state
log "  iface=$(basename "$iface") class=$(cat "$iface/bInterfaceClass" 2>/dev/null) sub=$(cat "$iface/bInterfaceSubClass" 2>/dev/null) proto=$(cat "$iface/bInterfaceProtocol" 2>/dev/null)"
driver=$(cat "$iface/driver/module" 2>/dev/null || readlink "$iface/driver" 2>/dev/null || echo "none")
log "  driver bound to iface6: $driver"

if [ "$(cat "$iface/bInterfaceClass")" != ff ] ||
   [ "$(cat "$iface/bInterfaceSubClass")" != 42 ] ||
   [ "$(cat "$iface/bInterfaceProtocol")" != 01 ] ||
   [ ! -d "$iface/ep_06" ] || [ ! -d "$iface/ep_87" ]; then
    log "Interface 6 is not the expected ADB transport; subclass=$(cat "$iface/bInterfaceSubClass" 2>/dev/null)"
    exit 7
fi

# Unbind any kernel driver from interface 6 — it blocks userspace pigeon_adb
ifname=$(basename "$iface")
if [ -d "$iface/driver" ]; then
    log "  Unbinding kernel driver from $ifname"
    echo "$ifname" > "$iface/driver/unbind" 2>/dev/null || true
    sleep 1
fi

# Also check devnode exists and is accessible
if [ ! -c "$PIGEON_NODE" ]; then
    log "  devnode $PIGEON_NODE not a char device — waiting"
    sleep 3
fi
ls -la "$PIGEON_NODE" 2>&1 | while read line; do log "  $line"; done

# Wait for the host's adb server to discover the die. pigeon_bringup.py (or our
# own GPIO+fastboot boot) leaves the die enumerated; the host's adbd connects
# as transport "pigeon". Poll until `adb -s pigeon shell` works.
ready=0
for attempt in 1 2 3 4 5 6 7 8; do
    result=$(die 'echo READY' 2>&1) || true
    if echo "$result" | grep -q READY; then ready=1; break; fi
    log "  adb attempt $attempt: $(echo "$result" | tr '\n' ' ' | head -c 100)"
    sleep 3
done
[ "$ready" = 1 ] || { log "host adb cannot reach die after 8 retries"; exit 7; }
# DON'T kill usb_bulk_raw10 — it holds the FFS ep0 descriptors that keep
# the USB function configured. pigeon_iq_tx coexists by opening ep2 alongside it.
# (Killing it deconfigures the function and breaks the host-side URB path.)

# Unbind any kernel driver from interface 10 on the HOST so capture_pigeon.c
# can CLAIMINTERFACE via USBDEVFS.
iface10="$d/$(basename "$d"):1.10"
if [ -d "$iface10/driver" ]; then
    ifname10=$(basename "$iface10")
    log "  Unbinding kernel driver from $ifname10 (data interface)"
    echo "$ifname10" > "$iface10/driver/unbind" 2>/dev/null || true
    sleep 1
fi
die 'touch /tmp/pigeon_stop; sleep 1; rm -f /tmp/tx.b64 /tmp/pigeon_stop' || exit 7
payload=$(busybox base64 "$PIGEON_IQ" | tr -d '\r\n')
[ -n "$payload" ] || exit 7
while [ -n "$payload" ]; do
    # Android mksh supports substring expansion. Avoid 16 extra shell pipelines.
    # shellcheck disable=SC3057
    chunk=${payload:0:1600}
    die "printf %s '$chunk' >> /tmp/tx.b64" || exit 7
    # shellcheck disable=SC3057
    payload=${payload:1600}
done
expected=$(busybox md5sum "$PIGEON_IQ" | cut -d ' ' -f1)
actual=$(die 'busybox base64 -d /tmp/tx.b64 > /tmp/iq.new && chmod 755 /tmp/iq.new && busybox md5sum /tmp/iq.new' | cut -d ' ' -f1)
[ -n "$expected" ] && [ "$expected" = "$actual" ] || { log "transfer mismatch"; exit 8; }
log "Sender verified, starting with halves=$HALVES"
die 'mv /tmp/iq.new /tmp/pigeon_iq_tx && rm -f /tmp/tx.b64' || exit 8
initial_nf=$((2284 + FREQ - 5470))

# CMD_APPLY_CFG (command 9) is deliberately NOT used here. OpenDJI's bench
# findings (findings/sdr/g2-pigeon-analog-rx-and-display.md) show that sending
# the DSP RX-config message 0x1d in SEARCH mode switches the DFE to an
# AMT-like bursty output with ~25% dead gaps, which breaks continuous video.
# The stock CP handles BW, antenna and gain in its own SEARCH cycle. Only the
# NF (tuning frequency) is set via CMD_SET_NF through the pigeon_iq_tx sender.
log "  Skipping CMD_APPLY_CFG (breaks SEARCH continuous mode)"

request_nf "$initial_nf" || exit 9
BUDGET="${TG_ANALOG_PIGEON_BUDGET:-6}"
die "busybox nohup /tmp/pigeon_iq_tx $HALVES budget=$BUDGET </dev/null >/tmp/iq_tx.log 2>&1 & echo \$! >/tmp/iq.pid" || log "launch channel closed unexpectedly, checking PID"
sleep 1
check_sender || {
    log "Live sender executable not verified"
    die 'touch /tmp/pigeon_stop' || true
    exit 8
}
log "Live sender SHA-256 matches the staged sender"
if ! nf_applied "$initial_nf"; then
    sleep 1
    if ! nf_applied "$initial_nf"; then
        log "No successful Pigeon mailbox reply for initial NF $initial_nf"
        die 'touch /tmp/pigeon_stop' || true
        exit 9
    fi
fi
log "Pigeon mailbox accepted initial NF $initial_nf with zero faults. RF sync still required."

# Leave IQ normalization automatic. Forcing a fixed right shift throws
# away weak-signal resolution and skips the hook's peak measurement.
# Diagnostic snapshot: read mailbox state so the host log shows whether the
# radio is actually streaming and what the signal level looks like.
MB_SEQ=$((0x0F800000 + 8 * 4))    # mb[8]  = write sequence (halves written)
MB_SH=$((0x0F800000 + 10 * 4))    # mb[10] = active shift tier
MB_PK=$((0x0F800000 + 11 * 4))    # mb[11] = sampled input peak before IQ8 conversion
MB_NF9=$((0x0F800000 + 9 * 4))    # mb[9]  = last applied NF
sleep 2
diag=$(die "
  seq=\$(busybox devmem $(printf '0x%X' $MB_SEQ) 32 2>/dev/null) || seq=ERR
  sh=\$(busybox devmem $(printf '0x%X' $MB_SH) 32 2>/dev/null) || sh=ERR
  pk=\$(busybox devmem $(printf '0x%X' $MB_PK) 32 2>/dev/null) || pk=ERR
  nf=\$(busybox devmem $(printf '0x%X' $MB_NF9) 32 2>/dev/null) || nf=ERR
  echo seq=\$seq sh=\$sh pk=\$pk nf=\$nf
" | tr -d '\r') || diag="read failed"
log "  Mailbox diag: $diag"

# NOW re-enable keepalive — pigeon_iq_tx is running and owns the bulk endpoints.
# The agent uses other interfaces; it won't interfere with the running sender.
if [ "${1:-}" != "--sender-only" ]; then
    setprop dji.sdrs_agent_service 1
    log "  dji_sdrs_agent re-enabled for keepalive"
fi

if [ "${1:-}" = "--sender-only" ]; then
    log "Sender-only launch. Active CP unknown."
    sums=sender-only
fi
printf '%s\n' "$sums" > "$STAGE/pigeon_nf.ready"
log "Pigeon sender running. Host must verify bulk throughput."
