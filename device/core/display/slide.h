/*
 * The popup's slide-in: where the card is `t` ms into a slide of `dur` ms from `from` to `to`
 * (ease-out cubic: fast at first, settling on `to`).
 *
 * Header-only so a host test can drive it. SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef SLIDE_H
#define SLIDE_H

static inline int slide_x(int from, int to, long t, long dur) {
    if (t >= dur) return to;
    if (t <= 0) return from;
    double u = 1.0 - (double)t / (double)dur;
    double x = to + (from - to) * u * u * u;
    return (int)(x < 0 ? x - 0.5 : x + 0.5);
}

#endif
