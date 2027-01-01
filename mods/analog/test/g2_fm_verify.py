# SPDX-License-Identifier: AGPL-3.0-or-later
"""Verify a stopped g2_fm_probe recording on the host, without a connected device.

python3 -I g2_fm_verify.py CAPTURE [--copy SNAPSHOT FILE] [--on-us START END] [--off-us START END]

CAPTURE contains probe.log, timeline.s8 and the final rolling fm*.s8 slots.
--copy adds a full window saved separately before its slot rotated. A snapshot
alone holds only 6 ms of nominal samples. Never join snapshots as continuous FM.
Optional, manually observed time intervals must use the same G2 CLOCK_MONOTONIC
microseconds as the probe. They label USB receipt, not the RF clock. Omit them
if synchronization or VTX timing is uncertain. Older records without precise
timing never receive a VTX label. Adler-32 checks accidental copy damage only.
"""
import argparse
import re
import sys
import zlib
from pathlib import Path

WINDOW = 3_840_000
SNAPSHOT = 92_160
SAVED = re.compile(
    r"saved (fm\d+\.s8)(?: at \d+)? (\d+) bytes in (\d+) us"
    r"(?: snapshot=(\d+)(?: start_us=(\d+) end_us=(\d+) adler32=([0-9a-f]{8}))?)?"
)


def require(condition, why):
    if not condition:
        raise ValueError(why)


def verify(directory, intervals=(), copies=()):
    intervals = sorted(intervals)
    last_end = -1
    for start, end, state in intervals:
        require(0 <= start < end and start >= last_end and state in ("on", "off"),
                "invalid or overlapping manual intervals")
        last_end = end

    lines = (directory / "probe.log").read_text().splitlines()
    require([s for s in lines if s.startswith("probe ended")] == ["probe ended rc=0"]
            and lines[-1] == "probe ended rc=0", "missing or failed probe completion")
    records, slots = [], {}
    previous = -1
    for line in lines:
        if not line.startswith("saved "):
            continue
        match = SAVED.fullmatch(line)
        require(match, "malformed save record")
        slot, size, duration, index, start, end, checksum = match.groups()
        require(int(size) == WINDOW, "wrong window size")
        if index is not None:
            require(int(index) == len(records) and slot == f"fm{len(records) % 3}.s8",
                    "missing or out-of-order snapshot or slot")
        label = "unknown"
        if start is not None:
            start, end = int(start), int(end)
            require(previous < start < end and end - start == int(duration),
                    "inconsistent USB completion times")
            previous = end
            for lo, hi, state in intervals:
                if lo <= start and end < hi:
                    label = state
        slots[slot] = len(records)
        records.append(dict(slot=slot, index=index, start=start, end=end, adler=checksum,
                            vtx=label, check="snapshot only"))
    require(records, "no complete windows")
    modes = {(r["index"] is not None, r["start"] is not None) for r in records}
    require(len(modes) == 1, "mixed probe log formats")
    indexed, timed = modes.pop()
    timeline = directory / "timeline.s8"
    if indexed:
        require(timeline.stat().st_size == len(records) * SNAPSHOT, "timeline length mismatch")
    else:
        require(not timeline.exists(), "timeline has no snapshot index in this legacy log")
        for record in records:
            record["check"] = "legacy, unverified"
    paths = {i: directory / slot for slot, i in slots.items()}
    for idx, filename in copies:
        idx = int(idx)
        require(indexed and 0 <= idx < len(records) and idx not in paths, "invalid or duplicate copy index")
        paths[idx] = Path(filename)
    for idx, path in paths.items():
        require(path.stat().st_size == WINDOW, f"{path.name} length mismatch")
        if not indexed:
            continue
        with timeline.open("rb") as stream:
            stream.seek(idx * SNAPSHOT)
            prefix = stream.read(SNAPSHOT)
        data = path.read_bytes()
        require(len(data) == WINDOW and data[:SNAPSHOT] == prefix, f"snapshot {idx} prefix mismatch")
        check = "prefix only"
        if timed:
            require(f"{zlib.adler32(data):08x}" == records[idx]["adler"], f"snapshot {idx} checksum mismatch")
            check = "prefix + checksum"
        records[idx]["check"] = check
    return records


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--copy", action="append", nargs=2, default=[], metavar=("SNAPSHOT", "FILE"))
    for state in ("on", "off"):
        parser.add_argument(f"--{state}-us", action="append", type=int, nargs=2, default=[], metavar=("START", "END"))
    args = parser.parse_args()
    markers = [(a, b, state) for state in ("on", "off") for a, b in getattr(args, state + "_us")]
    try:
        windows = verify(args.directory, markers, args.copy)
    except (OSError, ValueError) as exc:
        sys.exit(f"recording check failed: {exc}")
    print("snapshot slot start_us end_us manual_vtx copy_check")
    for r in windows:
        print(*(v if v is not None else "-" for v in (r["index"], r["slot"], r["start"], r["end"], r["vtx"], r["check"])))
