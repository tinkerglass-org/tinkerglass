// SPDX-License-Identifier: AGPL-3.0-or-later
/* Host test for pll_trim.h: fraction math, room limits, slew limiting, and closed-loop
 * drift tracking without panel blackouts. */
#include "../view/pace.h"
#include "../view/pll_trim.h"
#include <math.h>
#include <stdio.h>

static int fails;
#define CHECK(c, ...) do { if (!(c)) { fails++; printf("FAIL %s:%d %s: ", __func__, __LINE__, #c); printf(__VA_ARGS__); puts(""); } } while (0)

int main(void) {
    /* 1. Available trim room stops cleanly before fraction crosses 0 or 1 */
    CHECK(fabs(pll_trim_room(100.0, 0.5) - PLL_TRIM_MAX_PPM) < 1e-6, "capped at max_ppm");
    CHECK(fabs(pll_trim_room(100.0, 0.01) - (0.01 / 100.01 * 1e6)) < 1e-3, "near-zero fraction limits room");
    CHECK(pll_trim_room(100.0, 0.0) == 0.0 && pll_trim_room(100.0, 1.0) == 0.0, "out of range gives 0");

    /* 2. Register fraction round-trip preserves upper 8 bits and matches ppm */
    uint32_t fake_regs[4] = { 0, 0, 0xa5000000u, 0 };
    pll_trim_t t = { .reg = fake_regs, .whole = 99.0, .own = 0.4, .max_ppm = pll_trim_room(99.0, 0.4) };
    pll_trim_set(&t, 0.0);
    const uint32_t f0 = fake_regs[2] & 0x00ffffffu;
    CHECK((fake_regs[2] & 0xff000000u) == 0xa5000000u, "upper control bits untouched");
    CHECK(fabs((double)f0 / 16777216.0 - 0.4) < 1e-6, "0 ppm matches own fraction");
    pll_trim_set(&t, 100.0);
    const uint32_t f1 = fake_regs[2] & 0x00ffffffu;
    const double ratio = (99.0 + (double)f1 / 16777216.0) / (99.0 + (double)f0 / 16777216.0);
    CHECK(fabs((ratio - 1.0) * 1e6 - 100.0) < 0.05, "+100 ppm exact (got %.3f)", (ratio - 1.0) * 1e6);
    pll_trim_set(&t, 999.0);
    CHECK(t.cur_ppm == 100.0, "out-of-bounds ppm ignored");

    /* 3. Slew rate <= 1 ppm/refresh and deadband holds steady */
    pll_trim_set(&t, 0.0);
    t.base_ppm = 0.0;
    CHECK(pll_trim_steer(&t, 50.0) == 0.0, "inside deadband: no change");
    const double p1 = pll_trim_steer(&t, 2000.0);
    CHECK(p1 > 0.0 && p1 <= PLL_TRIM_SLEW_PPM + 1e-9, "slewed by <= 1 ppm (got %.3f)", p1);

    /* 4. Closed-loop flight with +35 ppm camera drift: tracks continuously with ZERO extra panel blinks */
    for (int dir = -1; dir <= 1; dir += 2) {
        const double NTSC = 1001e6 / 60000.0;
        const double drift_ppm = dir * 35.0;
        pace_t p;
        pace_init(&p, 0.0);
        p.trim_on = 1;
        p.field = NTSC;
        p.h1 = PACE_H; p.v1 = PACE_V;
        pace_set(&p);
        pll_trim_t tr = { .reg = fake_regs, .whole = 99.0, .own = 0.4, .max_ppm = 250.0 };
        pll_trim_set(&tr, 0.0);

        double vs = 1e6;
        double f = vs - PACE_AHEAD;
        int resets = 0, late = 0;
        for (int i = 0; i < 60 * 600; i++, f += NTSC * (1.0 + drift_ppm * 1e-6)) {
            const double T = pace_period(&p) / (1.0 + tr.cur_ppm * 1e-6);
            while (vs < f) {
                pace_vsync(&p, vs);
                if (p.trim_ready) pll_trim_steer(&tr, p.trim_err);
                vs += T;
            }
            pace_begin(&p);
            const double w = pace_rows(&p, 0, f);
            if (w < 100.0 || w > T - 500.0) late++;
            pace_end(&p);
            if (!p.set) { resets++; pace_set(&p); }
        }
        CHECK(resets == 0, "dir=%d: needed %d panel resets during 10-min drift", dir, resets);
        CHECK(late == 0, "dir=%d: %d late fields during 10-min drift", dir, late);
        CHECK(fabs(p.ahead - PACE_AHEAD) < 400.0, "dir=%d: final ahead=%.0f us", dir, p.ahead);
    }

    if (!fails) puts("pll_trim: ok");
    return fails ? 1 : 0;
}
