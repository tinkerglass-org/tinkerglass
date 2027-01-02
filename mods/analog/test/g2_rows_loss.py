# SPDX-License-Identifier: AGPL-3.0-or-later
"""Compare complete-only and bounded interpolation on simulated DMA repeats."""
from pathlib import Path
import subprocess
import sys


def replay_timing(folder: Path, std: str, height: int, signal: bytes, paths: list[str]) -> None:
    """Copy only the locations of exact 256-byte repeats, never captured video."""
    for path in paths:
        capture = Path(path).read_bytes()
        assert len(capture) == len(signal)
        data = bytearray(signal)
        repeated = 0
        for i in range(46080, len(data), 256):
            old = i - 46080
            if capture[i:i+256] == capture[old:old+256]:
                data[i:i+256] = data[old:old+256]
                repeated += 256
        encoded = subprocess.check_output([folder / 'rows-host'], input=data)
        result = subprocess.run([folder / 'unpack-host', std, '--repair'], input=encoded, capture_output=True)
        assert result.returncode in (0, 4)
        assert len(result.stdout) % (520 * height * 3 // 2) == 0
        print(std, 'replayed', Path(path).parent.name + '/' + Path(path).name,
              'repeat_bytes', repeated, 'row_pairs', len(encoded)//1576, result.stderr.decode().strip())


def main(folder: Path) -> None:
    for std, height in [('ntsc', 240), ('pal', 288)]:
        original = subprocess.check_output([folder / 'signal', std])
        replay_timing(folder, std, height, original, sys.argv[2:])
        for period in (0, 180, 100, 50, 10):
            data = bytearray(original)
            if period:
                for i in range(46080, len(data) - 2559, 2560 * period):
                    data[i:i + 2560] = data[i - 46080:i - 46080 + 2560]
            encoded = subprocess.check_output([folder / 'rows-host'], input=data)
            for mode in ([], ['--repair']):
                result = subprocess.run([folder / 'unpack-host', std, *mode],
                                        input=encoded, capture_output=True)
                assert result.returncode in (0, 4)
                count, left = divmod(len(result.stdout), 520 * height * 3 // 2)
                assert not left
                print(std, 'repeat_every_chunks', period, 'repair', int(bool(mode)),
                      result.stderr.decode().strip(), flush=True)
                if not period:
                    assert count == (12 if std == 'ntsc' else 8)
                if period == 100:
                    assert (count > 0) == bool(mode)


if __name__ == '__main__':
    main(Path(sys.argv[1]))
