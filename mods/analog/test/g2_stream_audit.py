# SPDX-License-Identifier: AGPL-3.0-or-later
# /// script
# dependencies = ["numpy"]
# ///
"""Measure long exact repeats in Pigeon FM-S8 and replay their positions on clean video.

uv run g2_stream_audit.py --control ntsc.s8 --decoder ./tg-replay \
    --decoder ./opendji-replay capture/*.s8
The control preserves sample count. USB stalls, missing time and RF noise are
not simulated. A lag here is measured in delivered samples, not wall time.
"""
import argparse
import collections
import re
import subprocess
import tempfile
from pathlib import Path

import numpy as np

HALF = 23040
LAGS = (HALF, 2 * HALF, 3 * HALF, 4 * HALF)


def repeats(x, lag):
    if len(x) <= lag:
        return []
    same = x[lag:] == x[:-lag]
    edges = np.diff(same.astype(np.int8), prepend=np.int8(0), append=np.int8(0))
    starts, ends = np.flatnonzero(edges == 1), np.flatnonzero(edges == -1)
    return [(int(a) + lag, int(b) + lag) for a, b in zip(starts, ends) if b - a > 512]


def inject(control, spans, lag):
    y = control.copy()
    for a, b in spans:
        # A span may cross multiple cycles. Read back already injected bytes.
        for i in range(a, b, lag):
            end = min(b, i + lag)
            y[i:end] = y[i - lag:end - lag]
    return y


def run(decoder, path):
    out = subprocess.check_output([decoder.resolve(), path], text=True)
    return max(map(int, re.findall(r'longest_run=(\d+)', out)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('samples', type=Path, nargs='+')
    parser.add_argument('--control', type=Path)
    parser.add_argument('--decoder', type=Path, action='append', default=[])
    args = parser.parse_args()
    if bool(args.control) != bool(args.decoder):
        parser.error('use --control and --decoder together')
    total = 0
    counts = collections.Counter()
    lengths, distinct = [], []
    results = collections.defaultdict(list)
    if args.control:
        control = np.fromfile(args.control, dtype='i1')
        for exe in args.decoder:
            print(exe.name, 'clean longest_run', run(exe, args.control))
    with tempfile.TemporaryDirectory() as folder:
        test = Path(folder) / 'repeats.s8'
        for path in args.samples:
            x = np.fromfile(path, dtype='i1')
            if len(x) <= max(LAGS):
                parser.error(f'{path} too short for audit')
            total += len(x)
            for lag in LAGS:
                spans = repeats(x, lag)
                counts[lag] += sum(b - a for a, b in spans)
                if lag != 2 * HALF:
                    continue
                lengths.extend(b - a for a, b in spans)
                distinct.extend(len(np.unique(x[a:b])) for a, b in spans)
                if args.control:
                    if len(control) != len(x):
                        parser.error(f'control must have same length as {path}')
                    inject(control, spans, lag).tofile(test)
                    for exe in args.decoder:
                        results[exe].append(run(exe, test))
    print('windows', len(args.samples), 'bytes', total)
    for lag in LAGS:
        print('lag', lag, 'bytes', counts[lag], f'{100*counts[lag]/total:.3f}%')
    if lengths:
        print('lag', 2 * HALF, 'runs', len(lengths), 'length min/median/max',
              min(lengths), np.median(lengths), max(lengths),
              'distinct values min/median', min(distinct), np.median(distinct))
    for exe, values in results.items():
        print(exe.name, 'injected longest_run histogram', sorted(collections.Counter(values).items()))


if __name__ == '__main__':
    main()
