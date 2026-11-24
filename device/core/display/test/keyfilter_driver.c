/* Host driver for keyfilter.h. stdin, one command per line:
 *   hidden 0|1           an app is (not) in front
 *   ev <type> <code> <value>
 *   read                 filter the events given since the last read, print
 *                        the kept ones as "type code value", then "--"
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#include <stdio.h>
#include <string.h>

#include "../keyfilter.h"

int main(void) {
    static const unsigned codes[] = { 158, 28, 108, 103, 106, 105 };   /* the contract's buttons */
    kf_state s;
    memset(&s, 0, sizeof s);
    struct input_event ev[64];
    size_t n = 0;
    int hidden = 0;
    char line[128];
    while (fgets(line, sizeof line, stdin)) {
        unsigned type, code;
        int value;
        if (sscanf(line, "hidden %d", &hidden) == 1) continue;
        if (sscanf(line, "ev %u %u %d", &type, &code, &value) == 3 && n < 64) {
            memset(&ev[n], 0, sizeof ev[n]);
            ev[n].type = (unsigned short)type;
            ev[n].code = (unsigned short)code;
            ev[n].value = value;
            n++;
            continue;
        }
        if (!strncmp(line, "read", 4)) {
            size_t k = kf_filter(&s, ev, n, hidden, codes, 6);
            for (size_t i = 0; i < k; i++) printf("%u %u %d\n", ev[i].type, ev[i].code, ev[i].value);
            printf("--\n");
            n = 0;
        }
    }
    return 0;
}
