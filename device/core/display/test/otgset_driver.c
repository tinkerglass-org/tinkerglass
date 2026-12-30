/* Host test of otgset.h. SPDX-License-Identifier: AGPL-3.0-or-later */
#include <stdio.h>
#include "../otgset.h"

#define CHECK(c, m) do { if (!(c)) { printf("FAIL: %s\n", m); fails++; } } while (0)

static int calls, answer, last_status;
static void *manager, *last_manager;
static void *instance(void) { return manager; }
static int status(void *m, int st) { calls++; last_manager = m; last_status = st; return answer; }

int main(void) {
    int fails = 0, object;
    otgset s = { 0 };

    CHECK(otgset_step(&s, 0, instance, status) == 0 && !calls, "no manager yet: not called");
    manager = &object;
    answer = -1001;
    CHECK(otgset_step(&s, 10, instance, status) == 0 && !calls, "not before the retry time");
    CHECK(otgset_step(&s, 1000, instance, status) == 0 && calls == 1, "the UI is not ready: tried once");
    CHECK(last_manager == &object && last_status == OTGSET_AVAILABLE, "called with the manager and the status");
    answer = 0;
    CHECK(otgset_step(&s, 2000, instance, status) == 1 && calls == 2, "taken");
    CHECK(otgset_step(&s, 9000, instance, status) == 0 && calls == 2, "once only");

    otgset none = { 0 };
    int r = 0, rounds = 0;
    for (long t = 0; !r && rounds < 1000; t += OTGSET_RETRY_MS, rounds++) r = otgset_step(&none, t, NULL, NULL);
    CHECK(r == -1 && rounds == OTGSET_TRIES, "another firmware without the symbols: gives up");
    CHECK(otgset_step(&none, 1000000, instance, status) == 0 && calls == 2, "and stays quiet");
    if (!fails) printf("OK\n");
    return fails != 0;
}
