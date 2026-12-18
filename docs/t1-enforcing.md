# Goggles N3 under enforcing SELinux

The zv300 firmware contract for 01.00.0900 still marks support untested and
boot start disabled. Treat the following as a review of PR #228. Hardware
validation of the versioned installer does not extend to this backend.

## Files and ownership

Enforcing policy prevents creation of the usual version directory on the
vendor partition. The flat planner places preload libraries and the launcher
in existing vendor directories. Other payloads live under the current data
directory. See [the firmware contract](../contract/firmware.json) and
[the planner](../host/core/src/flat.ts) for paths.

[The host writer](../host/core/src/vendorpush.ts) coordinates staging,
mount checks and readback with a service that replaces or removes files.
It operates independently of tgd. Per-file verification cannot prevent a
partial update across files. Both operations attempt a verified read-only
remount after the file loop, including on failure. Cleanup also runs when the initial writable
remount or its verification fails. An absent mount entry cannot confirm
read-only mode. Fake-device tests cover these checks. A lost connection
can still prevent restoration.

[Flat install](../host/core/src/flatinstall.ts) can replace a stock GPS
library. The firmware digest identifies the expected input. Preserve the
unit's original in the configured backup directory and verify its stock
digest before restoration. Never include either copy in a bundle or commit.
Do not remove libraries while processes can still map them.

A flat update records both file lists in `flat.pending` before replacing
payloads. The launcher stays stock during maintenance or an incomplete
update. The host publishes `flat.index` after verification and removes
the pending inventory last. A failed removal retains the inventory for
retry. Purge removes the application data root only after GPS verification
and vendor cleanup. A disconnected host can leave a maintenance lock.

Manual installation requires stock GPS on this firmware. The updated
starter checks `BOOT_OFF` for automatic starts. The shared `DISABLED`
marker blocks both manual and automatic starts. Older starters do not
recognize the new marker.

## Session status

The launcher records the UI process ID and removes the marker on normal
exit. If the shell cannot see the process, the host accepts two matching
marker reads. An interrupted launcher can leave a stale marker and matching
health report. Even a healthy status can then be stale. A changing marker
during the check invalidates the first observation. A future liveness check
needs fresh evidence from the launcher or UI.

Uninstall, web installation and behavior on other units or firmware remain
unverified on hardware. Keep boot start disabled pending validation.
