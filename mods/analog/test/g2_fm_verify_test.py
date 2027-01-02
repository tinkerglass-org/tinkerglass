# SPDX-License-Identifier: AGPL-3.0-or-later
"""Use the real recording loop's sample function with synthetic bytes on the host."""
import re
import runpy
import subprocess
import tempfile
from pathlib import Path

here = Path(__file__).resolve().parent
verify = runpy.run_path(str(here / "g2_fm_verify.py"))["verify"]
fixture = r"""
#define G2_PROBE_FIXTURE
#include "g2_fm_probe.c"
int main(void) {
    unsigned char buf[15361];
    timeline = open("timeline.s8", O_WRONLY|O_CREAT|O_EXCL, 0600);
    if (timeline < 0 || sample(buf, 0, 12) || collecting) return 1;
    for (int i = 0; i < 4; i++) {
        if (prepare()) return 2;
        for (unsigned j = 0; j < sizeof buf; j++) buf[j] = (unsigned char)(j + i);
        for (int j = 0; j < 250; j++)
            if (sample(buf, sizeof buf, 1000000u * (i + 1) + 1000u * j)) return 3;
        if (count != i + 1) return 4;
        if (i == 0 && rename("fm0.s8", "first.s8")) return 5;
    }
    puts("probe ended rc=0");
    return close(timeline);
}
"""

with tempfile.TemporaryDirectory() as tmp:
    d = Path(tmp)
    subprocess.run(["cc", "-std=gnu11", "-O2", "-I", str(here), "-x", "c", "-", "-o", "writer"],
                   input=fixture, text=True, cwd=d, check=True)
    log = d / "probe.log"
    real = subprocess.check_output(["./writer"], text=True, cwd=d)
    log.write_text(real)
    markers = [(900000, 1400000, "off"), (2100000, 3300000, "on")]
    windows = verify(d, markers, [(0, d / "first.s8")])
    assert [w["vtx"] for w in windows] == ["off", "unknown", "on", "unknown"]
    assert all(w["check"] == "prefix + checksum" for w in windows)
    assert verify(d)[0]["check"] == "snapshot only"
    assert all(w["vtx"] == "unknown" for w in verify(d))

    def rejects(why, *args):
        try:
            verify(d, *args)
        except ValueError as exc:
            assert why in str(exc), exc
        else:
            raise AssertionError(why)

    rejects("overlapping", markers + [(1100000, 2300000, "on")])
    rejects("prefix mismatch", [], [(0, d / "fm0.s8")])
    for bad, why in [
        (real.replace("end_us=1249000", "end_us=1249001"), "inconsistent"),
        (real.replace("snapshot=1", "snapshot=0"), "out-of-order"),
        (real.replace("rc=0", "rc=8"), "failed probe"),
    ]:
        log.write_text(bad)
        rejects(why)
    log.write_text(real)
    slot = d / "fm1.s8"
    original = slot.read_bytes()
    slot.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))
    rejects("checksum mismatch")
    slot.write_bytes(original)
    log.write_text(re.sub(r" start_us=.*", "", real))
    assert verify(d, markers)[1]["check"] == "prefix only"
    assert verify(d, markers)[1]["vtx"] == "unknown"
    timeline = d / "timeline.s8"
    timeline.write_bytes(timeline.read_bytes()[:-1])
    rejects("timeline length")
    timeline.unlink()
    log.write_text(re.sub(r" snapshot=.*", "", real))
    assert all(w["check"] == "legacy, unverified" and w["vtx"] == "unknown" for w in verify(d, markers))
