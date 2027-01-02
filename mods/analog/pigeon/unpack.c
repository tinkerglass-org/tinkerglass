// SPDX-License-Identifier: AGPL-3.0-or-later
/* Pipe receiver. Only output the chosen height so a single rawvideo consumer
 * cannot mistake a standard switch for an extra field. */
#include "rows.h"
#include <stdio.h>
#include <string.h>
static pr_receiver receiver;
static unsigned height;

static int write_field(void *ctx, const uint8_t *picture, unsigned n) {
    (void)ctx;
    if (receiver.height != height) return -1;
    return fwrite(picture, 1, n, stdout) != n;
}
int main(int argc, char **argv) {
    if (argc == 3 && !strcmp(argv[2], "--repair")) receiver.repair = 1;
    else if (argc != 2) return 2;
    if (!strcmp(argv[1], "ntsc")) height = 240;
    else if (!strcmp(argv[1], "pal")) height = 288;
    else return 2;
    uint8_t data[15360];
    size_t n;
    while ((n = fread(data, 1, sizeof data, stdin))) {
        pr_receive(&receiver, data, (unsigned)n, write_field, NULL);
        if (ferror(stdout)) return 3;
    }
    if (ferror(stdin) || fflush(stdout)) return 3;
    fprintf(stderr, "NV12 520x%u fields=%u discarded=%u repaired=%u pairs_filled=%u\n",
        height, receiver.complete, receiver.discarded, receiver.repaired, receiver.repaired_pairs);
    if (receiver.batches)
        fprintf(stderr, "batches=%u gaps=%u samples=%u repeated=%u lines=%u on_time=%u vsyncs=%u pairs=%u lock=%u\n",
                receiver.batches, receiver.holes, receiver.samples, receiver.repeated, receiver.lines,
                receiver.on_time, receiver.vertical, receiver.pairs, receiver.locked);
    return receiver.complete ? 0 : 4;
}
