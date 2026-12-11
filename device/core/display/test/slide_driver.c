/* Host driver for slide.h. argv: <from> <to> <dur>; prints slide_x for t = -1, 0 .. dur + 1, one
 * per line. SPDX-License-Identifier: AGPL-3.0-or-later */
#include <stdio.h>
#include <stdlib.h>

#include "../slide.h"

int main(int argc, char **argv) {
    if (argc != 4) return 2;
    int from = atoi(argv[1]), to = atoi(argv[2]);
    long dur = atol(argv[3]);
    for (long t = -1; t <= dur + 1; t++) printf("%d\n", slide_x(from, to, t, dur));
    return 0;
}
