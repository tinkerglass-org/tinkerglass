// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef ANALOG_FIELD_QUEUE_H
#define ANALOG_FIELD_QUEUE_H
#include <pthread.h>
#include "picture.h"

/* ---- decoder → scaler: fields that are still growing ---- */
#define FIELDS 3
static struct {
    pthread_mutex_t mu; pthread_cond_t cv;
    field_t f[FIELDS];
    unsigned begun, taken;      /* fields started by the decoder / finished by the scaler */
    int lines[FIELDS];          /* decoded so far */
    double sent[FIELDS];        /* when the last of them was complete on the air, but for the radio's constant delay */
    int state[FIELDS];          /* GROWING, SHOW, or DROP */
    int clear[FIELDS];          /* SHOW: a clear picture */
    int quit;
} P = { .mu = PTHREAD_MUTEX_INITIALIZER, .cv = PTHREAD_COND_INITIALIZER };
enum { GROWING, SHOW, DROP };

#endif
