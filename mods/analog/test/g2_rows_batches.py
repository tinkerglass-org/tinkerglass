# SPDX-License-Identifier: AGPL-3.0-or-later
"""Compare offline batched sender output to the unbatched decoder."""
from pathlib import Path
import subprocess
import sys

root = Path(sys.argv[1])


def stream(data, inverse=False):
    opts = ["--invert"] if inverse else []
    direct = subprocess.check_output([root/"rows-host", *opts], input=data)
    wire = subprocess.check_output([root/"rows-host", "--batches", *opts], input=data)
    assert len(wire) % 1576 == 0
    records = [wire[i:i+1576] for i in range(0, len(wire), 1576)]
    rows = b"".join(p for p in records if p[8:12] != b"\xff\xff\0\0")
    assert direct == rows
    return wire


def check(name, std, data, inv, expect):
    wire = stream(data, inv)
    rx = subprocess.run([root/"unpack-host", std], input=wire, capture_output=True)
    assert rx.returncode in (0, 4)
    decoded, status = rx.stderr.decode().splitlines()
    metrics = {k: int(v) for k, v in (item.split("=") for item in status.split())}
    assert metrics["batches"] == (len(data)+92159)//92160 and not metrics["gaps"]
    if expect:
        assert f"fields={expect} " in decoded and metrics["lock"] == 3
    print(name, int(inv), decoded, status, "bytes="+str(len(wire)), flush=True)


for system, count in [("ntsc", 12), ("pal", 8)]:
    check(system, system, subprocess.check_output([root/"signal", system]), False, count)
for source in map(Path, sys.argv[2:]):
    for inverse in (False, True):
        check(source.parent.name+"/"+source.name, "ntsc", source.read_bytes(), inverse, None)
