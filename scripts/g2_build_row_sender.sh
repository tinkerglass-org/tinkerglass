#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Optional offline build. Keep the raw sender and upstream checkout intact.
set -euo pipefail
cd "$(dirname "$0")/.."
out=${1:-out/g2-bench/rows}
sdr=${OPENDJI_SDR:-../sources/repos/opendji/sdr}
mkdir -p "$out"
src=mods/analog
flags=(-O3 -mcpu=cortex-a7 -marm -mfloat-abi=softfp -mfpu=neon-vfpv4
       -ffp-contract=off -fno-math-errno -ffreestanding -fno-builtin -ffunction-sections
       -fdata-sections -DCVBS_ROW_SINK -DTG_RECEIVER_LAYOUT=2 -DCVBS_OUT_YUV)
python3 -I - "$sdr/pigeon_iq_tx.c" <<'PY' |
from pathlib import Path
import sys
s = Path(sys.argv[1]).read_text()
def change(old, new, count=1):
    global s
    if s.count(old) != count:
        sys.exit("OpenDJI batch writer changed. Review the adapter before building.")
    s = s.replace(old, new)
change('g_usb_stack[16384]', 'g_usb_stack[65536]')
marker = 'static __attribute__((used, noreturn)) void usb_writer_entry(void)'
change(marker, '#include "sender_adapter.h"\n' + marker)
change('write_all_usb(g_usb_fd,', 'row_batch(g_usb_fd,')
change('write_all_usb(ufd,', 'row_batch(ufd,')
change('    init_phase_lut();', '''    if (is_7m) return 2;
    pr_sender_init(&row_tx, 0, row_write, &row_output);
    init_phase_lut();''')
print(s)
PY
arm-none-eabi-gcc "${flags[@]}" -I"$sdr" -I"$src/pigeon" -nostdlib -static \
    -Wl,--gc-sections,--build-id=none,-Ttext-segment=0x10000,-z,noexecstack,-e,_start -x c - "$src/pigeon/sender.c" \
    "$src/pigeon/encoder.c" "$src/view/fm_cvbs_demod.c" -lm -lc -lgcc -o "$out/pigeon_iq_tx_rows"
arm-none-eabi-size "$out/pigeon_iq_tx_rows"
test -z "$(arm-none-eabi-nm -u "$out/pigeon_iq_tx_rows")"
