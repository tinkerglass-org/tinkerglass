// SPDX-License-Identifier: AGPL-3.0-or-later
// Host bench replay. With -DREFERENCE and -I<OpenDJI>/sdr use its FM decoder.
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#ifdef REFERENCE
#include <fm_cvbs_demod.h>
#define NAME "OpenDJI"
#else
#include "../view/fm_cvbs_demod.h"
#include "../view/pigeon_stream.h"
#include "../view/pigeon_repeat.h"
#define NAME "TinkerGlass"
#endif
static fm_cvbs_demod_t d;
int main(int argc, char **argv) {
    if (argc != 2) return 1;
    FILE *f = fopen(argv[1], "rb");
    if (!f) return 2;
    for (int inv=0; inv<=1; inv++) {
        rewind(f);
        fm_cvbs_init(&d,15360000,1);
        d.invert_fm=inv;
#ifdef REFERENCE
        int8_t samples[15360]; /* OpenDJI USB request size */
        unsigned seq=0, peak_rows=0;
#else
        int8_t samples[5120];
        d.flywheel=1;
        unsigned skipped=0;
#ifndef UNFILTERED
        pigeon_history_t history = {0};
        unsigned pending=0;
#endif
        uint8_t ph[5120], at=0;
#endif
        unsigned locked=0, total=0, accepted=0, run=0, best=0;
        size_t n;
        while ((n=fread(samples,1,sizeof samples,f))>0) {
            unsigned before=d.frames_completed;
#ifdef REFERENCE
            fm_cvbs_push_phase_i8(&d, samples, (uint32_t)n, seq++);
#else
#ifndef UNFILTERED
            if (pigeon_repeated(&history,samples,(unsigned)n)) {
                pending+=(unsigned)n;
                skipped+=(unsigned)n;
                continue;
            }
            if (pending) {
                fm_cvbs_skip(&d,pending);
                pending=0;
                before=d.frames_completed;
            }
#endif
            at=pigeon_phase(at,samples,ph,(unsigned)n);
            fm_cvbs_process_phase8(&d,ph,(uint32_t)n);
#endif
            total++;
            locked+=!!d.hsync_locked;
            if (d.frames_completed!=before) {
#ifdef REFERENCE
                if (d.rows_last_field > peak_rows) peak_rows=d.rows_last_field;
                int good=d.hsync_locked && d.rows_last_field>=180;
#else
                /* A free-running flywheel also completes fields on noise. */
                int good=d.hsync_locked && d.v_locked;
#endif
                if (good) { accepted++; if (++run>best) best=run; }
                else run=0;
            }
        }
        if (ferror(f) || !total) { fclose(f); return 3; }
        printf("%s inv=%d horizontal_lock=%u/%u vsync=%u fields=%u",NAME,inv,locked,total,d.vsync_count,d.frames_completed);
        printf(" synced_fields=%u longest_run=%u",accepted,best);
#ifdef REFERENCE
        printf(" peak_rows=%u\n",peak_rows);
#else
        printf(" stale_samples=%u",skipped);
        printf(" good_lines=%u vertical_lock=%d\n",d.hsync_on_time,d.v_locked);
#endif
    }
    fclose(f);
}
