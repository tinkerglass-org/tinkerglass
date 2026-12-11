/* Host driver for view.h. stdin, one tab-separated command per line; every answer ends with "--":
 *   types                                  AL_TYPES, one per line
 *   rows <types,> <selected> <hide mask>   the table indices shown, space-separated
 *   rowof <types,> <selected> <hide> <idx> the row showing table index idx, or -1
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../view.h"

static int parse_lut(char *s, int *lut) {
    int n = 0;
    for (char *t = strtok(s, ","); t && n < 32; t = strtok(NULL, ",")) lut[n++] = atoi(t);
    return n;
}

int main(void) {
    char line[1024];
    while (fgets(line, sizeof line, stdin)) {
        line[strcspn(line, "\n")] = 0;
        char *f[6] = { line };
        for (int i = 1; i < 6 && f[i - 1]; i++) {
            char *t = strchr(f[i - 1], '\t');
            if (t) { *t = 0; f[i] = t + 1; }
        }
        if (!strcmp(f[0], "types")) {
            for (int i = 0; i < AL_NTYPES; i++) printf("%d\n", AL_TYPES[i]);
        } else if ((!strcmp(f[0], "rows") && f[3]) || (!strcmp(f[0], "rowof") && f[4])) {
            int lut[32], rows[AL_LUT_MAX];
            int n = parse_lut(f[1], lut);
            int k = al_rows(lut, n, atoi(f[2]), (unsigned)strtoul(f[3], NULL, 0), rows);
            if (!strcmp(f[0], "rows")) {
                for (int r = 0; r < k; r++) printf(r ? " %d" : "%d", rows[r]);
                printf("\n");
            } else {
                printf("%d\n", al_row_of(rows, k, atoi(f[4])));
            }
        }
        printf("--\n");
        fflush(stdout);
    }
    return 0;
}
