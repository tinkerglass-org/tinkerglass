// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_PIGEON_WEAK_H
#define TG_PIGEON_WEAK_H
#include "rows.h"

/* Experimental NTSC replay at 15.36 MS/s. One decoder per signed FM stream.
 * The synchronous callback consumes a single PRW1 record before returning.
 * It must not reenter the decoder. Nonzero return permanently stops output.
 * Reset on known loss or retune. Free discards the unconfirmed tail.
 * Do not interleave output with another encoder on the same receiver. */
typedef struct pr_weak pr_weak;
pr_weak *pr_weak_new(pr_sink, void *);
int pr_weak_feed(pr_weak *, const int8_t *, unsigned);
void pr_weak_gap(pr_weak *);
void pr_weak_free(pr_weak *);
#endif
