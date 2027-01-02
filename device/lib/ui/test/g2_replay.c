// SPDX-License-Identifier: AGPL-3.0-or-later
// Replay the numeric events from the host shell script through the device decoder.
#include <stdio.h>
#include "g2_input.h"
#include "../g2_gesture.h"

int main(void) {
    static const char *keys[] = { [TG_UI_LEFT]="LEFT", [TG_UI_RIGHT]="RIGHT",
        [TG_UI_UP]="UP", [TG_UI_DOWN]="DOWN", [TG_UI_BACK]="BACK", [TG_UI_OK]="OK" };
    g2_gesture g = {0};
    int type, code, value;
    while (scanf("%d%d%d", &type, &code, &value) == 3) {
        struct input_event ev = { .type=type, .code=code, .value=value };
        int k = g2g_feed(&g, &ev);
        if (k != TG_UI_NONE) puts(keys[k]);
    }
    return !feof(stdin);
}
