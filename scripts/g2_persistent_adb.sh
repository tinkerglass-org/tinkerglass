#!/usr/bin/env bash
# g2_persistent_adb.sh — Plant sys_perf hooks for persistent ADB on G2 (V01.15).
#
# Mechanism (proven on N3 by LAP87/OpenDJI, confirmed available on G2):
#   sys_perf_monitor.sh compresses logs in /blackbox/system/sys_perf/{0..3}
#   using "busybox tar -zvcf ... -C <dir> <filename>" with unquoted filenames.
#   A filename containing shell metacharacters executes as code under uid 0,
#   domain u:r:dji_services:s0.
#
#   The hook file triggers /data/dji/boot-adb.sh, which:
#     1. Sets service.adb.root=1 + service.adb.tcp.port=5555
#     2. Toggles sys.usb.config → rndis,mass_storage,bulk,acm,adb
#     3. Waits for adbd to come up with a fast poll loop
#     4. Re-arms the hooks for the next boot
#
# Prerequisites:
#   - G2 must be DUML-rooted (ADB active, uid 0, u:r:su:s0)
#   - /blackbox must be mounted rw (stock: mmcblk0p21, ext4, rw)
#   - /data must be mounted rw (stock: mmcblk0p22, ext4, rw)
#
# Safety:
#   - Never touches /system /vendor bootloader OTP efuse RPMB
#   - Only writes to /data/dji/ and /blackbox/system/sys_perf/{0..3}
#   - Kill switch: touch /data/dji/perma_off on device
#   - Logs to /data/dji/perma.log on device
#
# Usage:
#   ./scripts/g2_persistent_adb.sh [--serial SERIAL] [--yes]
#   ./scripts/g2_persistent_adb.sh --verify   # check if hooks are planted
#   ./scripts/g2_persistent_adb.sh --remove   # remove hooks + scripts
#
set -euo pipefail

ADB="${ADB:-adb}"
SERIAL="${TG_SERIAL:-}"
DRY_RUN=1
MODE="install"

for arg in "$@"; do
  case "$arg" in
    --serial) shift; SERIAL="${1:-}"; shift || true ;;
    --serial=*) SERIAL="${arg#*=}" ;;
    --yes) DRY_RUN=0 ;;
    --verify) MODE="verify" ;;
    --remove) MODE="remove" ;;
    *) ;;
  esac
done

if [ -n "$SERIAL" ]; then
  ADB="$ADB -s $SERIAL"
fi

adb_sh() {
  $ADB shell "$@" 2>&1
}

check_device() {
  local dev
  dev=$(adb_sh "getprop ro.product.device" | tr -d '\r\n')
  if [ "$dev" != "e3t_zv900" ]; then
    echo "ERROR: Expected e3t_zv900 (G2), got '$dev'. Aborting."
    exit 1
  fi
  local uid
  uid=$(adb_sh "id -u" | tr -d '\r\n')
  if [ "$uid" != "0" ]; then
    echo "ERROR: Not root (uid=$uid). Run DUML root first."
    exit 1
  fi
  echo "Device: G2 (e3t_zv900), root OK"
}

verify_hooks() {
  echo "=== Checking persistent ADB state ==="
  echo "--- /data/dji/ ---"
  adb_sh 'ls -la /data/dji/boot-adb.sh /data/dji/usb_adb.sh 2>/dev/null || echo "scripts: NOT FOUND"'
  adb_sh '[ -f /data/dji/perma_off ] && echo "kill switch: ACTIVE" || echo "kill switch: not set"'
  adb_sh '[ -f /data/dji/perma_ok ] && echo "last boot: OK" || echo "last boot: not yet"'
  echo "--- sys_perf hooks ---"
  for d in 0 1 2 3; do
    local count
    count=$(adb_sh "ls /blackbox/system/sys_perf/$d/ 2>/dev/null | grep -c 'ktop.log.99999'" | tr -d '\r\n')
    echo "  dir $d: $count hook files"
  done
  echo "--- log ---"
  adb_sh 'tail -10 /data/dji/perma.log 2>/dev/null || echo "(no log yet)"'
}

remove_hooks() {
  echo "=== Removing persistent ADB ==="
  for d in 0 1 2 3; do
    adb_sh "rm -f /blackbox/system/sys_perf/$d/ktop.log.99999* 2>/dev/null"
    echo "  cleaned dir $d"
  done
  adb_sh 'rm -f /data/dji/boot-adb.sh /data/dji/usb_adb.sh 2>/dev/null'
  echo "  removed scripts"
  echo "Done. ADB will NOT persist after next reboot."
}

install_hooks() {
  echo "=== Installing persistent ADB (sys_perf hook method) ==="

  if [ "$DRY_RUN" = "1" ]; then
    echo ""
    echo "DRY RUN — pass --yes to actually write to device."
    echo "This will:"
    echo "  1. Create /data/dji/boot-adb.sh and /data/dji/usb_adb.sh"
    echo "  2. Plant 4 hook files in each of /blackbox/system/sys_perf/{0..3}"
    echo "  3. After next reboot, ADB will come up automatically"
    echo ""
    echo "Kill switch: adb shell 'touch /data/dji/perma_off'"
    return
  fi

  echo "--- Creating /data/dji/ scripts ---"
  adb_sh 'mkdir -p /data/dji'

  # boot-adb.sh: runs from sys_perf hook, enables ADB
  adb_sh 'cat > /data/dji/boot-adb.sh << '\''BOOTEOF'\''
#!/system/bin/sh
LOG=/data/dji/perma.log
USB=/data/dji/usb_adb.sh
HOOKBASE=/blackbox/system/sys_perf
USBADB=rndis,mass_storage,bulk,acm,adb
LATE=1800
mkdir -p /data/dji 2>/dev/null
rearm() {
  d=0
  while [ "$d" -le 3 ]; do
    rm -f "$HOOKBASE/$d"/ktop.log.*.tar.gz 2>/dev/null
    i=1
    while [ "$i" -le 4 ]; do
      touch "$HOOKBASE/$d/ktop.log.999990${i};x=\${PATH:0:1};sh \${x}data\${x}dji\${x}boot-adb.sh" 2>/dev/null
      i=$((i + 1))
    done
    d=$((d + 1))
  done
}
if [ -f /data/dji/perma_off ]; then
  echo "=== $(date) boot-adb: disabled" >> "$LOG"
  exit 0
fi
rearm
up=$(cut -d. -f1 /proc/uptime)
echo "=== $(date) boot-adb uptime=$up ===" >> "$LOG"
bootid=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)
sw_mark="/data/dji/usb_switched_${bootid}"
if [ -n "$bootid" ] && [ ! -f "$sw_mark" ]; then
  sh /data/dji/usb_adb.sh force >> "$LOG" 2>&1
  if [ "$(getprop init.svc.adbd)" = "running" ] && \
     [ "$(getprop sys.usb.state)" = "$USBADB" ]; then
    touch "$sw_mark"
    echo "forced USB switch OK" >> "$LOG"
  else
    echo "forced USB switch FAILED" >> "$LOG"
  fi
fi
st=$(getprop init.svc.adbd)
us=$(getprop sys.usb.state)
if [ "$st" = "running" ] && [ "$us" = "$USBADB" ] && [ -e /dev/usb-ffs/adb/ep2 ]; then
  bootid=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)
  [ -n "$bootid" ] && echo "$bootid" > /data/dji/perma_bootid
  echo "already OK (adbd=$st usb=$us)" >> "$LOG"
  exit 0
fi
if [ "$up" -ge "$LATE" ]; then
  echo "late trigger (${up}s); skipping" >> "$LOG"
  exit 0
fi
if [ ! -f "$USB" ]; then
  echo "missing $USB" >> "$LOG"
  exit 1
fi
sh "$USB" >> "$LOG" 2>&1
st=$(getprop init.svc.adbd)
us=$(getprop sys.usb.state)
echo "adbd=$st usb=$us" >> "$LOG"
if [ "$st" = "running" ] && [ "$us" = "$USBADB" ]; then
  touch /data/dji/perma_ok
  bootid=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)
  [ -n "$bootid" ] && echo "$bootid" > /data/dji/perma_bootid
  echo "perma-adb OK" >> "$LOG"
else
  echo "adb switch did not stick" >> "$LOG"
fi
echo "=== $(date) boot-adb end ===" >> "$LOG"
BOOTEOF'
  adb_sh 'chmod 755 /data/dji/boot-adb.sh'
  echo "  boot-adb.sh: OK"

  # usb_adb.sh: USB composition switch
  adb_sh 'cat > /data/dji/usb_adb.sh << '\''USBEOF'\''
#!/system/bin/sh
LOG=/data/dji/usb_adb.log
USBADB=rndis,mass_storage,bulk,acm,adb
USBNOADB=rndis,mass_storage,bulk,acm
echo "=== $(date) usb_adb start ===" >> "$LOG"
setprop service.adb.root 1
setprop service.adb.tcp.port 5555
FORCE=0
[ "$1" = "force" ] && FORCE=1
st=$(getprop init.svc.adbd)
us=$(getprop sys.usb.state)
if [ "$FORCE" = "0" ] && [ "$st" = "running" ] && [ "$us" = "$USBADB" ] && [ -e /dev/usb-ffs/adb/ep2 ]; then
  echo "already up" >> "$LOG"
  exit 0
fi
setprop sys.usb.config none
sleep 1
setprop sys.usb.config "$USBADB"
i=0; ok=0
while [ "$i" -lt 50 ]; do
  st=$(getprop init.svc.adbd)
  us=$(getprop sys.usb.state)
  if [ "$st" = "running" ] && [ "$us" = "$USBADB" ] && [ -e /dev/usb-ffs/adb/ep2 ]; then
    ok=1; break
  fi
  sleep 0.25
  i=$((i + 1))
done
echo "adbd=$st usb=$us ok=$ok polls=$i" >> "$LOG"
if [ "$ok" != "1" ]; then
  echo "failed; reverting" >> "$LOG"
  setprop sys.usb.config "$USBNOADB"
  sleep 2
fi
echo "=== $(date) usb_adb end ===" >> "$LOG"
USBEOF'
  adb_sh 'chmod 755 /data/dji/usb_adb.sh'
  echo "  usb_adb.sh: OK"

  echo "--- Planting sys_perf hooks ---"
  for d in 0 1 2 3; do
    adb_sh "mkdir -p /blackbox/system/sys_perf/$d 2>/dev/null"
    adb_sh "rm -f /blackbox/system/sys_perf/$d/ktop.log.*.tar.gz 2>/dev/null"
    for i in 1 2 3 4; do
      adb_sh "touch '/blackbox/system/sys_perf/$d/ktop.log.999990${i};x=\${PATH:0:1};sh \${x}data\${x}dji\${x}boot-adb.sh'"
    done
    echo "  dir $d: 4 hooks planted"
  done

  echo ""
  echo "=== Persistent ADB installed ==="
  echo "After next reboot, ADB should come up automatically."
  echo "Kill switch: adb shell 'touch /data/dji/perma_off'"
  echo "Log: adb shell 'cat /data/dji/perma.log'"
  echo ""
  echo "NOTE: First boot after install may take up to ~5 minutes for"
  echo "sys_perf_monitor to fire. The host RNDIS route (192.168.60.1)"
  echo "must be configured to reach ADB over TCP 5555."
}

# --- Main ---
check_device

case "$MODE" in
  install) install_hooks ;;
  verify)  verify_hooks ;;
  remove)  remove_hooks ;;
esac
