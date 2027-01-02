# G2 radio-side video prototype

The offline worker accepts signed one-byte FM discriminator samples at 15.36 MS/s. It performs sync detection, NTSC/PAL identification, luma and chroma decoding on the producer side. It converts the existing decoder's 640 samples across an active line to 520 pixels and emits a pair of lines as soon as both are available. The standalone encoder holds one decoder output line and one packet. The sender buffers up to eight packets per write. No full-field buffer is needed on the producer.

The design follows the public description of [radio-side line decoding](https://halo.racecopter.io/analog.html). It reuses the project's OpenDJI-derived decoder. PRW1 is a local test format with no claim of compatibility with any other implementation.

## What runs today

- `scripts/g2_build_rows.sh` builds a static ARMv7 Linux filter for the Cortex-A7, an AArch64 receiver and native Mac equivalents in `out/g2-bench/rows`. Both filters use standard input and output. Nothing is installed or started on the goggles.
- `mods/analog/test/g2_rows_arm.sh` runs the encoder and receiver in a QEMU Cortex-A7 VM with generated colour video. It checks the number of complete fields, luminance contrast and chroma. It uses a bare VM test program and byte-aligned memory routines. Linux I/O and USB timing are outside this test.
- `mods/analog/test/g2_rows_replay.sh` takes individual .s8 recordings and starts with a fresh decoder for every polarity and recording.
- `uv run --offline python -I mods/analog/test/g2_rows_loss.py out/g2-bench/rows` models periodic repeated samples. Optional .s8 arguments copy positions of equal 256-byte spans 46,080 samples apart onto clean video. This cannot reconstruct missing samples, arrival timing or transmitter power.
- `scripts/g2_build_row_sender.sh` produces a separate `out/g2-bench/rows/pigeon_iq_tx_rows` ARMv7 binary from the local OpenDJI source. Both its threaded and synchronous writers send the FM batches through the same decoder. The adapter requires 15.36 MS/s. The build checks its insertion points, leaves upstream source untouched and does not replace the staged sender or change the launch scripts.
- The G2 viewer detects PRW1 or raw FM at startup. Two different valid records identify PRW1. The service also requires two consecutive batch markers before reporting a live sender. The viewer expands complete fields to the existing 640-wide scaler input. It requires three consecutive field IDs for video status and sends a black field after 100 ms without fresh picture data. Markers never count as video. There is no new signal strength estimate. The quick bar uses the fraction of source lines with on-time horizontal sync.
- `uv run --offline python -I mods/analog/test/g2_rows_batches.py out/g2-bench/rows` compares every pixel packet from the batched pipe worker with the original unbatched worker. Pass individual .s8 captures as additional arguments to test both polarities. Each batch-mode input must end on a 2,560-sample boundary. The QEMU and native tests use the actual sender adapter and substitute a fragmented memory stream for USB. They check the field data entering the scaler. Neither the hardware radio nor panel is emulated.

## Wire format

Every 1,576-byte record begins with ASCII PRW1, a 32-bit field counter, then 16-bit values for even first row, field height, width and Fletcher-16 check. Integers are little endian. The check covers header bytes 4 through 13 and the pixel payload. The payload has two 520-byte Y lines followed by 520 bytes of interleaved Cb and Cr, averaged vertically. A complete field is 520 by 240 or 520 by 288 in NV12. The consumer can receive arbitrary fragments of a packet.

A control record has row 65535 and height zero. Its sequence counts input batches. The payload starts with six little-endian 32-bit counters for samples, repeated samples, lines, on-time syncs, vertical syncs and emitted pairs. Byte 40 carries horizontal and vertical lock in bits 0 and 1. These cumulative counters describe the input before the current batch. They roll over modulo 2³². A missing or repeated control sequence invalidates a partial field. Control records are sent even during signal loss.

The producer requires both horizontal and vertical sync and agreement between the line count and the voted standard. It skips repeated sample blocks. The receiver normally accepts only complete fields. Optional `--repair` interpolates a total of at most three missing pairs between valid rows of the same field. Damaged checksums, missing field starts and gaps beyond the limit never trigger a previous-field fill. The receiver reports repaired fields and pairs. The experiment is for bench use only.

| Steady input | Bytes per field | Nominal transport rate |
| --- | ---: | ---: |
| NTSC at 59.94 fields/s | 189,120 | 11.34 MB/s |
| PAL at 50 fields/s | 226,944 | 11.35 MB/s |
| Raw FM | n/a | 15.36 MB/s |

The table excludes control records. One per 92,160 samples adds about 0.26 MB/s. With controls, nominal transport is about 11.6 MB/s, around 24% below raw FM. The maximum write is 12,608 bytes. The viewer buffers one complete field before scaling. The real die must sustain one full input batch every 6 ms. Neither that throughput nor end-to-end latency has been measured on the goggles.

## Test results

Each clean control lasts 250 ms including acquisition. The Mac pipeline and ARM VM reconstructed 12 complete NTSC fields and 8 PAL fields. The host tests also cover reversed FM polarity, noisy repeated input, partial records, missing rows, damaged data, explicit sample gaps and sink failure.

| Input | NTSC fields | PAL fields |
| --- | ---: | ---: |
| Clean control | 12 | 8 |
| One repeated block in 100, strict | 0 | 0 |
| One repeated block in 100, repair | 12 | 5 |
| One repeated block in 10, repair | 0 | 0 |

The 40 saved R1 recordings gave zero synchronized row pairs at either polarity. When just their repeat positions were applied to synthetic video, all 40 NTSC and all 40 PAL windows yielded row pairs. With repair enabled, 40 NTSC windows yielded 156 complete fields in total, and 31 PAL windows yielded 56. The injected repetitions degrade video. The experiment cannot rule out larger losses, weak RF or tuning problems in the actual recordings. There was no confirmed VTX-on window in this data.

### Batched replay

The new sender path matched every unbatched picture packet on both controls and all 80 replays. At the last marker, 3,778,560 samples into each recording, the two generated controls had 98.6% and 98.8% on-time line sync. The best saved R1 replay had 18 out of 3,792 lines on time (0.475%). None produced a pair. The offline transport delivered all 42 markers per replay without gaps. That result tests framing only. The source files already passed through the old USB capture path. These measurements cannot distinguish a silent transmitter, tuning, receiver front end or losses upstream of the recording.

## Next measurement

An authorized running receiver would need a capture of the same source immediately after FM discrimination and again after transport, with producer sample counts and a known transmitter-on interval. Check horizontal periodicity and sustained vertical lock at the source first. Keep the VTX off until both recording paths are active. No transmission test was performed during this offline work.
