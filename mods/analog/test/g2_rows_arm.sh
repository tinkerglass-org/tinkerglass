#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Compile the same DSP and receiving code in an isolated Cortex-A7 test VM.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -f "$work/signal" "$work/video.s8" "$work/dsp.elf"; rmdir "$work"' EXIT
cc -O2 test/g2_rows_signal.c -lm -o "$work/signal"
for kind in ntsc pal; do "$work/signal" "$kind"; done > "$work/video.s8"
arm-none-eabi-gcc -O3 -std=gnu11 -ffp-contract=off -fno-math-errno -ffunction-sections \
  -fdata-sections -mcpu=cortex-a7 -mfpu=neon-vfpv4 -mfloat-abi=softfp -marm \
  -mno-unaligned-access -fno-builtin -fno-tree-loop-distribute-patterns \
  -DTG_RECEIVER_LAYOUT=2 -DCVBS_OUT_YUV -DCVBS_ROW_SINK -nostartfiles -Wl,--gc-sections,-Ttext=0x40200000,-e,_start \
  test/g2_rows_arm.c pigeon/encoder.c pigeon/receiver.c pigeon/transport.c pigeon/sender.c view/fm_cvbs_demod.c \
  -lm -lc -lgcc -o "$work/dsp.elf"
python3 -I - "$work" <<'PY'
import subprocess,sys
subprocess.run(["qemu-system-arm", "-machine","virt", "-cpu","cortex-a7",
    "-m","128M", "-nodefaults","-display","none","-nic","none",
    "-semihosting-config","enable=on,target=native",
    "-device","loader,file=dsp.elf,cpu-num=0",
    "-device","loader,file=video.s8,addr=0x41000000,force-raw=on"],
    cwd=sys.argv[1], timeout=50, check=True)
print("Cortex-A7 VM passed. 12 NTSC and 8 PAL fields with colour and luma checks.")
PY
