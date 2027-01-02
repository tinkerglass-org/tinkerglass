// SPDX-License-Identifier: AGPL-3.0-or-later
/* Exercise the G2 decision and stale-session cleanup without launching anything. */
#include <assert.h>
#include "../gen/tg_analog_contract.h"
#undef TG_RECEIVER_LAYOUT
#define TG_RECEIVER_LAYOUT 2
#include "../entry.c"

#define SAVED "locked=1\nband=R\nchannel=4\nfreq_mhz=5806\n"
int main(void) {
    assert(decide("", 1, 0) == E_NOTHING);
    assert(decide("", 0, ENTER_FRESH_MS+1) == E_NOTHING);
    assert(decide("", 0, 0) == E_LIST);
    assert(decide(SAVED, 0, 0) == E_TUNE);
    assert(decide("mode=1\n" SAVED, 0, 0) == E_LIST);
    assert(decide_service("", 1, 0, "mode=1\n" SAVED) == S_START); /* restore only */
    snprintf(g_cmd, sizeof g_cmd, "./analog.cmd");
    snprintf(g_conf, sizeof g_conf, "./analog.conf");
    snprintf(g_lock, sizeof g_lock, "./service.lock");
    assert(!cmd_append(g_cmd, "search all"));
    assert(!cmd_append(g_conf, "mode=1\n" SAVED));
    service_resume();
    assert(access(g_cmd, F_OK) < 0);
    char text[256];
    assert(read_file(g_conf, text, sizeof text) > 0 && strstr(text, SAVED) && strstr(text, "mode=0"));
    assert(home_text(text, sizeof text, "", SAVED,
        "state=viewing\nvideo=1\nlines=93\nstandard=NTSC\n", 1, 0, 0, 0) > 0);
    assert(strstr(text, "93% sync") && !strstr(text, "dB"));
    return 0;
}
