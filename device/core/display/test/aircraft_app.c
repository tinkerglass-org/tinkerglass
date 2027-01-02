/* An app whose first thread ends at once on SIGTERM and whose second still has the display for 400 ms, as PC Display's
 * decoder thread does: /proc then calls the process a zombie.
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <unistd.h>

static volatile sig_atomic_t g_stop;
static void on_term(int sig) { (void)sig; g_stop = 1; }

static void *decoder(void *arg) {
    (void)arg;
    while (!g_stop) usleep(1000);
    usleep(400000);
    _exit(0);
}

int main(void) {
    pthread_t t;
    signal(SIGTERM, on_term);
    if (pthread_create(&t, NULL, decoder, NULL)) return 1;
    puts("ready");
    fflush(stdout);
    while (!g_stop) usleep(1000);
    pthread_exit(NULL);
}
