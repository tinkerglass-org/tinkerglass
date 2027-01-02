// SPDX-License-Identifier: AGPL-3.0-or-later
/* Phase-only receivers test line timing directly at each frequency.
 * IQ receivers use level to shortlist candidates before video decoding. */
#ifndef ANALOG_SCAN_H
#define ANALOG_SCAN_H

#define SCAN_BANDS 11
extern const char SCAN_LETTER[SCAN_BANDS + 1];
extern const unsigned short SCAN_MHZ[SCAN_BANDS][8];

/* Writes the results (README.md, scan-results.txt) to `path` by rename. common: bands A B E F R only.
 * 0, -1 (no radio, or *stop became nonzero), or -2: the radio sent nothing (`scan` exits with SCAN_DEAF). */
#define SCAN_DEAF 4
int scan(const char *path, int common, const volatile int *stop);
#endif
