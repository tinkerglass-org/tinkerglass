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

## Experimental weak NTSC replay

Run the conventional decoder first. Compare the same signed FM recording with
the experimental encoder in a separate process. No goggles are required.

```sh
bash mods/analog/test/g2_rows_replay.sh capture.s8
bash mods/analog/test/g2_weak_replay.sh < capture.s8
bash mods/analog/test/g2_weak_replay.sh --nv12 < capture.s8 > scaled.nv12
ffplay -f rawvideo -pixel_format nv12 -video_size 1440x1080 -framerate 60000/1001 scaled.nv12
```

The last two commands are optional. Each saved picture is one scaled field.
The file contains every complete field, even those before the readiness
threshold. It omits pauses and expiry blanks. Playback speed cannot establish
receiver timing. Logs go to stderr. A valid input with no lock reports zero
fields and succeeds. Compare field counts and streaks explicitly.

The encoder checks a 768-line history of signed phase steps at 15.36 MS/s.
It looks for recurring sync pulses, a coherent NTSC burst and alternating
vertical intervals. It withholds a possible overlap until there is evidence
on both sides. A bracketed near-repeat can remove duplicate time. Known loss
must instead call `pr_weak_gap` to discard pending history and break the field
sequence. An unannounced gap can still damage the picture. No partial window
is flushed on EOF.

The encoder writes PRW1 row pairs through the same packet builder used by
the standard encoder. The replay fragments the records and exercises the
receiver, queue, freshness checks and scaler. Arrival time follows delivered
sample count. `ready` counts complete fields at or beyond a streak of three.
A long silence expires the picture. On resumption the receiver counts a
discard for resetting its parser, even at a clean record boundary.

A weak or unstable colour reference produces neutral chroma. Colour requires
agreement across the field and adjacent lines. The replay tests cover both
colour signs, grey, a faded burst, half-rate interpolation, corner strokes
with a changing value, repeated samples, gaps and a stopped sink. The
experimental encoder is excluded from the device build. It cannot acquire
PAL or burst-free video. Keep the normal decoder available. This test does
not verify USB pacing, actual RF reception, radio CPU load or panel visibility.
