# Goggles 2 feature status

This is the local Prism comparison for Goggles 2 (zv900, build 39158) and Goggles 3 (zv902). Both full development builds include the same five core modules and nine optional mods. An entry in the bundle only establishes that the code compiled. The G2 bench bundle is intentionally limited to the core and Analog.

## Startup permissions on build 39158

The two saved G2 property snapshots before and after HaloOS identify the same
userdebug build, 10.00.81.98, and the same enforcing boot flag. The flag alone
does not describe which actions the current shell may perform. The earlier
archive root snapshot is from build 6165 and should not be substituted for
the build 39158 baseline.

| Reference | What starts the display | Implication for a temporary session |
| --- | --- | --- |
| Archived HaloOS 0.9.169 | Its installed boot environment includes a custom security policy. Its launcher starts the DJI UI with a preloaded library. | That environment is absent on the stock boot. No HaloOS boot or policy changes are part of this port. |
| OpenDJI G2, revision 8ba0a59 | The G2 analog launcher requests the DJI application context before passing the preload to the UI. Its default workspace is under /data/local/tmp. | The reference bench guide identifies 10.00.81.84. The same application context was denied on the tested .98 boot. A directory named tmp under /data may reside on flash. |
| Prism G2 | The current host checks product identity, tools and the data directory. Its UI context probe can be skipped on denial. | A passing diagnostic alone cannot establish UI launch permission or RAM-only storage. |

The comparison uses the local archive's post-prep-baseline and post-halo
snapshots, its boot script and RE findings, and the OpenDJI G2 guide and
launcher. It does not rely on either project's startup files being installed.

### What changed during the successful retry

The G2 log records 36.994 seconds between a denied mount and a successful
one on the same development revision. The Mac terminal record resolves the
gap. A system-wide change to runtime enforcement preceded the successful
push. The two later healthy updates reused the original supervisor. None of
these events proves that a stock reboot can start the mod independently.
The old G2 launcher also lacked the current explicit UI context check.
The original installation left helper files and logs on flash.

### G2 bench checks and storage

The current zv900 contract uses `/data/tinkerglass` and overrides
`ram_tmp` to `/data/tinkerglass/tmp`. The earlier `/tmp/tinkerglass`
layout does not describe this checkout. Paths under `/data` can persist.
The launcher may also copy local policy and metadata files. Do not use
a deployment run when only volatile changes are authorized.

`scripts/g2_bench.sh --check` restarts the Mac ADB server once, waits up to
ten seconds for enumeration and runs the read-only device diagnostic.
On macOS it defaults to the libusb backend. With platform-tools 37.0.3 the
default backend left this G2 offline. The libusb backend brought it online
without unplugging USB. An explicit `ADB_LIBUSB` setting takes precedence.

The diagnostic pins one ADB transport and checks the G2 product and build
before and after reading the mode and Home service. Duplicate transports,
a changed target and an incomplete reply all fail the check. The JSON
result covers only the shell and Home. It cannot establish that files can
be staged, the app can launch or video is visible. This path exits before
deployment even when it succeeds. It has been verified with mock devices.

The deployment path requires a separate CLI preflight (`tg dev g2-check`)
which is absent from this checkout. A deployment attempt stops there.
The Home diagnostic cannot substitute for it. Staging the radio requires
an explicit `--stage-pigeon` request, which conflicts with `--check` and
`--skip-pigeon`. Keep the transmitter off until capture is ready.

### Cold boot checks on firmware 10.00.81.98

The first two rows are from the same fresh boot on December 30. The last two
are earlier observations on build 39158. All four checks confirmed the G2
product identity. The boot flag was enforcing. The runtime state was unreadable.

| Time since init | DJI UI and radio services | RAM filesystem | Reported write access | DJI UI context test |
|---|---|---|---|---|
| 00:19 | running | tmpfs | no | failed |
| 00:55 | running | tmpfs | no | failed |
| 01:03:33 | running | tmpfs | no | failed |
| 01:04:06 | running | tmpfs | no | failed |

A longer boot delay has no evidence of resolving either restriction. The two
fresh checks used read-only inventory and a no-op context check. Neither
attempted file creation. A prior attempt to create a directory in /tmp
failed. Leave DJI Home in control unless a supported development session
provides both permissions. Keep the transmitter off until the receiver is
running and recording.

The Mac logs are under `dumps/g2-bench-20261230/prism-r1/session-comparison`
in the Prism workspace. The fresh checks are `reboot-check-20261230T090640Z.log`
and `reboot-check-20261230T090716Z.log`.

## Reboot survival and recovery

The requested end state is an installation that survives a power cycle.
Whether Tinker runs automatically is a separate choice. The current build
does neither. The G2 build profile has no supported boot start on 39158.
The reference G2 port also marks its temporary installation mode unavailable.
The earlier working session depended on a different runtime security state.
That session is unsuitable as a reboot recovery test.

The G2 CLI rejects persistent installation and boot commands before sending
the helper over ADB. During a temporary launch the supervisor waits for
explicit confirmation that the stock service stopped. If a stop was
accepted but cannot be confirmed, it requests stock startup and abandons
the Tinker launch. It also requests the stock UI after a process creation
failure or an unexpected crash before startup health. Recovery issues one
start request. It reports rejection immediately or waits up to five seconds
for two consecutive running observations 100 ms apart. The offline service
tests cover rejection, a transient running state, delayed recovery and
timeout. Only a physical check can confirm that DJI Home actually appeared.

The G2 supervisor watches the service during the existing five-second
display handoff. A DJI restart cancels the Tinker launch and an unknown
state triggers recovery. At the 35-second health check, the loader report
must name the current process, match the expected modules and include at
least one display call. This is an activity check. It cannot confirm a
visible menu or functioning touch input. The check accepted all 34 earlier
successful reports with 5 to 45 frames. It rejected all 34 copies with
zero frames and all 34 with a different process ID.

For a future supported deployment, preserve DJI Home as the default while
testing a manually started version, require a recovery path independent of
Tinker and verify it from cold boots. Test failed launches and power loss
before considering automatic startup. No change to a protected partition
or to enforcement is part of the prototype.

The [radio-side decoder prototype](g2-pigeon-rows.md) builds a separate
ARMv7 sender. The G2 viewer recognizes both raw FM and the new PRW1
transport. The default sender remains unchanged. No alternative boot
or radio startup path has been installed.

## What to test first

1. **Temporary launch.** On the last cold start the G2 identified as userdebug and exposed root ADB. It denied the temporary filesystem mounts for the runtime and Pigeon and the application context needed for the UI. The Mac checks the RAM workspace and permission to launch before uploading a temporary install. The launcher repeats the permission check before stopping DJI Home. The program directory uses the existing tmpfs without a new mount. Power loss returns to stock, so each boot requires a new temporary deployment. Keep the stock partitions read-only. Keep the VTX off until a supported development session allows the full receiver and recording path to start.
2. **Home and input.** An earlier RAM session passed physical swipe left, two-finger Back and the original ANALOG tile in DJI Select Aircraft. Check them again after a fresh launch. Swipe up over Analog now requests the quick bar. Swiping left still opens the console. On build 39158 the isolated ARM quick bar and gesture fixtures passed. The physical listener on event7 received no events during its window. No gesture was confirmed during that window.
3. **5658 MHz reception.** Confirm the newly built sender and capture hook are the versions actually staged. Check the default R1 selection, the NF request of 2472, live USB throughput, repeated sample runs, line sync, consecutive locked fields and a moving picture. Keep an off baseline and capture the short on interval with timestamps. A successful side-file readback proves delivery only. At startup require the sender to report set_nf=2472, faults=0 and mb9=2472 before declaring it ready. A matching mailbox response still needs live RF verification. Search is disabled on G2. The G2 quick bar reports sync percentage because the FM stream has no calibrated signal strength.
4. **Return to digital.** Confirm the stock UI, selectable aircraft, radio service and digital USB interface return. Verify this repeatedly before adding optional modules individually.

## Compatibility checklist

| Area | Evidence and remaining check |
|---|---|
| Display, Menu, Settings | Previously loaded on the G2. Test the latest RAM-backed shared ring with the live panel, popup, stock drawer and stale-feed recovery. |
| Hub, Link | Bundled. Verify actual G2 head tracking, control and streaming transports separately. |
| Analog FPV | Menu and isolated ARM decoder tests passed. Live RF lock remains unverified. G3 uses Sparrow2 and G2 uses Pigeon. |
| Background | The G2 dump exports the configured bitmap and reload symbols. Verify preview, reset and persistence behavior in a temporary session. |
| Sounds | Check navigation, Back and the stock chime separately. |
| Aircraft List | The mod documents G3 firmware 01.00.1600 field offsets. Verify the G2 table, indices and bounds before enabling it alongside Analog. |
| OSD Fonts | Validate the G2 atlas and layout against a digital feed. |
| Network | Verify the G2 network interface and clean return to DJI digital mode. |
| PC Display | Verify hardware decoding, display ownership, touchpad exit and head tracking on G2. |
| Screen Cast | Verify a live G2 digital stream and overlay capture after testing Network. |
| fpvOS | The bundled DSP is for Sparrow2. It needs a separate Pigeon implementation before RF testing. |

The repository's experimental P1 Bridge and the external OpenOFDM checkout declare G3 only. Neither is in the two standard bundles compared here. Both full builds exceed the 3 MiB code budget. The smaller Analog bundle fits. Power-off clears a RAM deployment. Automatic boot startup is disabled in the G2 target profile.

## Reproducing the offline receiver test

Run from the product directory with the local OpenDJI reference checkout, a C compiler and NumPy in the uv cache.

```sh
d=../dumps/g2-bench-20261230/prism-r1
mods/analog/test/g2_replay.sh "$d"/prism-r1-a/*.s8 "$d"/prism-r1-b/*.s8
```

Each input is a 250 ms window of signed FM steps at 15.36 MS/s. The audit finds exact matches longer than 512 bytes. Across 40 windows, 9.405% of all samples were in such runs at a lag of 46,080 bytes, equivalent to two DMA halves. There were no such runs at one, three or four halves. OpenDJI commit 5faf3ad checks the immediately preceding half. That check alone would miss the observed lag.

The experiment replaces sections of a clean NTSC control with samples from 46,080 positions earlier, using each recording's repeat locations. It assumes stale blocks occupy elapsed sample time. It does not model RF noise, USB stalls or extra inserted time. The table shows the longest uninterrupted run of fields meeting each decoder's own lock criteria. Compare each decoder with its own control.

| Decoder | Clean | With measured repeat patterns, min / median / max |
| --- | ---: | ---: |
| Prism without filtering | 12 | 0 / 1 / 3 |
| Prism with stale blocks treated as gaps | 12 | 8 / 11 / 12 |
| OpenDJI reference checkout | 14 | 3 / 7.5 / 14 |

Prism flagged 9.48% of samples in the original recordings at 5,120-byte block granularity. Neither polarity produced locked fields on those recordings. There was no confirmed VTX-on window. This demonstrates decoder sensitivity and a mitigation. It does not identify which component produced the repeats or prove reception.

On the next permitted temporary session, verify the sender log and compare the repeated-block rate before powering the VTX. Recheck once the VTX is on. A sustained 5658 MHz test requires real horizontal and vertical lock and a moving image. Free-running fields can increment frame counters on noise.


## Cold boot bench check on 10.00.81.98

The Mac preflight rejected the G2 launch when the DJI context check failed.
Creating a private directory under the RAM-backed /tmp was also denied. The
temporary test harness ran under /data/tinkerglass/tmp with an isolated root.
Its directory was removed. DJI UI and radio services reported running, the
radio remained digital with interface subclass 43, and both stock partitions
remained read-only.

On the G2 ARM processor a 250 ms NTSC control gave 12 consecutive locked fields.
Replacing samples at the repeat locations from prism-r1-b/fm0.s8 gave one
consecutive field before filtering and eleven after filtering. The original
window gave zero. The shared NV12 buffer passed 120 frames with the pinned slot
intact and one simulated quick-bar request consumed exactly once. A mock USB
queue delivered 1,061,103 exact steps. An injected repeated pair resulted in one
46,080-sample gap before a short valid block. The matrix and quick bar rendered
offscreen using scripted inputs and simulated telemetry. No live RF or physical
display claim follows from these checks.
