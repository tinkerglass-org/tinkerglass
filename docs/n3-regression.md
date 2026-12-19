# Goggles N3 regression checklist

Proposed test coordinator: @wrexik. All rows are pending on a second N3. The current [N3 tracking PR](https://github.com/tinkerglass-org/tinkerglass/pull/238) targets zv300 firmware 01.00.0900.

Record the build SHA, firmware, browser family, OS and connection method. Omit serial numbers, account details and raw device logs. Use a bench setup with the aircraft powered off. Keep connection tests separate from installation. Never disconnect during a write.

| Check | Expected result | Actual result |
| --- | --- | --- |
| Connect immediately after a normal restart | Correct model and firmware appear, or an actionable retry prompt appears | Pending |
| Reconnect after an idle restart with the tab open | Device state refreshes and stale status clears | Pending |
| Cancel the device picker, then retry | Controls recover and one connection opens | Pending |
| Repeat three idle reconnects | No duplicate events, stuck spinner or stale device state | Pending |
| Review Analog alone and with a long executable name in the host fixture (#244) | The menu and installed index agree on the original Analog path | Pending |
| Change the selection in both install previews (#247) | Each partition updates independently. Unknown readings stay unknown | Pending |

## Support reports

For [#75](https://github.com/tinkerglass-org/tinkerglass/issues/75), record the last visible step, elapsed time, browser family and OS. Record whether a reload was needed. Review any shared excerpt for identifiers.

For [#157](https://github.com/tinkerglass-org/tinkerglass/issues/157), collect only redacted examples volunteered by owners. Request a known-good sample and a confirmed failure sample for each proposed memory or storage warning. Test repeated lines, missing logs and unrelated messages offline. Treat unavailable readings as unknown. Do not infer a fault from vendor identity.

## Result template

Build / firmware / browser / OS / test row / attempts / outcome / last visible step / redacted evidence / follow-up issue.
