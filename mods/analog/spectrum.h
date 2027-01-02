/* spectrum — shared-memory IPC for live spectrum scan results between
 * the scan process (analog_view) and the channel-selector UI (channels). */
#ifndef ANALOG_SPECTRUM_H
#define ANALOG_SPECTRUM_H

#include <stdint.h>
#include <string.h>
#include "bands.h"
#include "view/scan.h"

#define SPEC_MAX       (SCAN_BANDS * ANALOG_CHANNELS)
#define SPEC_DBM_NONE  (-127)

typedef struct {
    int      count;
    int      freq[SPEC_MAX];
    int      band[SPEC_MAX];
    int      ch[SPEC_MAX];
    int      dbm[SPEC_MAX];
    uint8_t  valid[SPEC_MAX];
    uint8_t  hit[SPEC_MAX];
    int      common;
    int      cursor;
    uint32_t sweeps;
    uint32_t seq;
    uint64_t req_id;
    int      peak[SPEC_MAX];
    int64_t  ts_ms;
} analog_spec_t;

typedef struct { int fd; uint64_t req_id; } analog_spec_rx_t;
typedef struct { int fd; uint64_t req_id; } analog_spec_tx_t;

static inline void spec_build_table(analog_spec_t *s, int common) {
    memset(s, 0, sizeof *s);
    s->cursor = -1;
    const int nb = common ? 5 : SCAN_BANDS;
    for (int b = 0; b < nb && b < SCAN_BANDS; b++)
        for (int c = 0; c < ANALOG_CHANNELS; c++) {
            if (s->count >= SPEC_MAX) break;
            s->freq[s->count] = SCAN_MHZ[b][c];
            s->band[s->count] = b;
            s->ch[s->count] = c;
            s->dbm[s->count] = SPEC_DBM_NONE;
            s->count++;
        }
}

static inline int spec_find_slot(const analog_spec_t *s, int band, int ch, int freq) {
    int best = -1, best_d = 999999;
    for (int i = 0; i < s->count; i++) {
        if (s->band[i] == band && s->ch[i] == ch) return i;
        const int d = s->freq[i] > freq ? s->freq[i] - freq : freq - s->freq[i];
        if (d < best_d) { best_d = d; best = i; }
    }
    return best;
}

static inline int spec_cleanest(const analog_spec_t *s, int prev) {
    int best = prev;
    for (int i = 0; i < s->count; i++)
        if (s->hit[i] && (best < 0 || s->dbm[i] > s->dbm[best])) best = i;
    return best;
}

static inline int spec_strongest_cluster(const analog_spec_t *s) {
    int best = -1;
    for (int i = 0; i < s->count; i++)
        if (s->valid[i] && (best < 0 || s->dbm[i] > s->dbm[best])) best = i;
    return best;
}

static inline int spec_slot_avg_dbm(const analog_spec_t *s, int slot) {
    return (slot >= 0 && slot < s->count) ? s->dbm[slot] : SPEC_DBM_NONE;
}

static inline void spec_update_slot(analog_spec_t *s, int i, int dbm) {
    if (i < 0 || i >= s->count) return;
    s->dbm[i] = dbm;
    s->valid[i] = 1;
    if (dbm > s->peak[i]) s->peak[i] = dbm;
}

static inline void spec_invalidate_slot(analog_spec_t *s, int i) {
    if (i >= 0 && i < s->count) s->valid[i] = 0;
}

static inline int analog_spec_rx_open(analog_spec_rx_t *rx, const char *dir, uint64_t req_id) {
    (void)dir; rx->fd = -1; rx->req_id = req_id; return -1;
}
static inline int analog_spec_rx_read(analog_spec_rx_t *rx, analog_spec_t *out) {
    (void)rx; (void)out; return 0;
}
static inline void analog_spec_rx_close(analog_spec_rx_t *rx) { (void)rx; }

static inline int analog_spec_tx_open(analog_spec_tx_t *tx, const char *scope, uint64_t req_id) {
    (void)scope; tx->fd = -1; tx->req_id = req_id; return -1;
}
static inline int analog_spec_tx_send(analog_spec_tx_t *tx, const analog_spec_t *s) {
    (void)tx; (void)s; return -1;
}
static inline void analog_spec_tx_close(analog_spec_tx_t *tx) { (void)tx; }

static inline void analog_spec_scope_from_file(const char *path, char *out, int sz) {
    (void)path; if (sz > 0) out[0] = 0;
}

#endif
