# Goggles 2 recording checks

These checks run offline against signed, one-byte FM phase **steps** at a nominal
15.36 million samples per second. Start each recording separately. A byte stream
of row packets, interleaved IQ or isolated timeline snapshots is a different input.

From the project root with Node 24 and a C compiler installed, run the controls.

```sh
node --import tsx --test --import=./host/leftovers.ts mods/analog/test/g2.test.ts mods/analog/test/g2_rows.test.ts
```

For a recording from the standalone diagnostic, first check the saved slots.

```sh
python3 -I mods/analog/test/g2_fm_verify.py CAPTURE
cc -O2 -std=c11 mods/analog/test/g2_line_probe.c -lm -o /tmp/g2-line-probe
/tmp/g2-line-probe < CAPTURE/fm0.s8
bash mods/analog/test/g2_rows_replay.sh CAPTURE/fm0.s8
```

If an OpenDJI source checkout and a cached NumPy environment for uv are available,
set OPENDJI_SDR to its sdr directory and run the decoder comparison on complete
3,840,000-byte windows.

```sh
sh mods/analog/test/g2_replay.sh CAPTURE/fm0.s8
```

## Reading the output

The line probe folds two successive 69,120-sample blocks independently at
each nominal line rate. It locates a 72-sample pulse relative to its neighbors
in the first block. The second score uses that same location and direction.
The CSV shows an independent second peak as a check. Each row pair covers
9 ms of waveform. Any final partial pair is ignored. Phase bins wrap at
976 for NTSC and 983 for PAL. Contrast and held_out are unitless.

Look for repeated positive held_out values and similar phase bins over multiple
windows for one standard. Compare with an off control. A step in the phase
between windows warrants checking for repeated or dropped samples. Several
different sample gaps can cause the same shift. Never infer a unique gap,
insert samples, or claim reception from this score alone.

A phase-only capture cannot establish gain or RF power. Label transmitter
intervals only if observed against the same monotonic clock. The rolling
window covers USB receipt time. Check vertical lock, consecutive complete
fields, output acceptance and actual changing imagery independently.
No test here establishes hardware readiness.
