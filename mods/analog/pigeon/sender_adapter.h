// SPDX-License-Identifier: AGPL-3.0-or-later
/* Included after the existing write_all_usb. Both upstream paths use one
 * writer at a time. The caller keeps ownership of the original FM batch
 * until every decoded record has drained or the write fails. */
#include "transport.h"
static pr_sender row_tx;
struct row_output { i32 fd; u32 *elapsed; };
static struct row_output row_output;
static int row_write(void *ctx, const uint8_t *p, unsigned n) {
    struct row_output *out = ctx;
    return write_all_usb(out->fd, (const i8 *)p, n, out->elapsed) == (i32)n ? 0 : -1;
}

static i32 row_batch(i32 fd, const i8 *buf, u32 n, u32 *elapsed) {
    if (!n || n > USB_BATCH_BYTES || n % PR_CHUNK) return -1;
    row_output.fd = fd;
    row_output.elapsed = elapsed;
    return pr_send(&row_tx, (const int8_t *)buf, n) ? -1 : (i32)n;
}
