// SPDX-License-Identifier: AGPL-3.0-or-later
/* Continuous fractional PLL clock trimming for DJI Goggles 3 (media0_pll).
 * Informed by Raven s2/rk_pll_trim.h and Tinkerglass PR #84 (AGPL-3.0-or-later):
 * writes only the 24-bit fractional register F of media0_pll via /dev/mem after
 * strict device-tree and register validation, tracking camera drift smoothly
 * without output_ctrl(0) blackouts. */
#ifndef ANALOG_PLL_TRIM_H
#define ANALOG_PLL_TRIM_H

#include <fcntl.h>
#include <math.h>
#include <stdint.h>
#include <unistd.h>
#ifndef _WIN32
#include <sys/mman.h>
#endif

#define PLL_TRIM_NODE     "/proc/device-tree/clocks/media0_pll/"
#define PLL_TRIM_TCXO     "/proc/device-tree/clocks/clk_tcxo/clock-frequency"
#define PLL_TRIM_MEM      "/dev/mem"
#define PLL_TRIM_FIXED    "dji,no-change-rate"
#define PLL_TRIM_VERSION  32u
#define PLL_TRIM_BASE_PPM 100.0
#define PLL_TRIM_MAX_PPM  250.0
#define PLL_TRIM_SLEW_PPM 1.0          /* max change per panel refresh */
#define PLL_TRIM_DEAD_US  75.0         /* phase deadband around PACE_AHEAD */
#define PLL_TRIM_FRAC_ON  (1u << 27)

typedef struct {
    volatile uint32_t *reg;
    void *map;
    size_t size;
    double whole;
    double own;
    double max_ppm;
    double cur_ppm;                    /* currently applied trim */
    double base_ppm;                   /* learned steady-state frequency offset */
} pll_trim_t;

static inline int pll_trim_read_be(const char *path, uint32_t *out, int count) {
    uint8_t buf[32];
    if (count <= 0 || count > 8) return -1;
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    ssize_t got = read(fd, buf, (size_t)count * 4u);
    close(fd);
    if (got != (ssize_t)count * 4) return -1;
    for (int i = 0; i < count; i++) {
        out[i] = ((uint32_t)buf[4 * i] << 24) | ((uint32_t)buf[4 * i + 1] << 16) |
                 ((uint32_t)buf[4 * i + 2] << 8) | (uint32_t)buf[4 * i + 3];
    }
    return 0;
}

/* Only the 24-bit fraction is touched, so trim stops before crossing 0 or 1. */
static inline double pll_trim_room(double whole, double own) {
    if (whole + own <= 0.0 || own <= 0.0 || own >= 1.0) return 0.0;
    const double edge = own < 1.0 - own ? own : 1.0 - own;
    const double room = edge / (whole + own) * 1.0e6;
    return room < PLL_TRIM_MAX_PPM ? room : PLL_TRIM_MAX_PPM;
}

static inline int pll_trim_frac_for(double whole, double own, double ppm, uint32_t *out_frac) {
    const double f = ((whole + own) * (1.0 + ppm * 1.0e-6) - whole) * 16777216.0;
    if (f < 0.0 || f >= 16777215.5) return -1;
    *out_frac = (uint32_t)(f + 0.5);
    return 0;
}

static inline void pll_trim_set(pll_trim_t *t, double ppm) {
    if (!t || !(fabs(ppm) <= t->max_ppm)) return;
    t->cur_ppm = ppm;
    if (!t->reg) return;
    uint32_t frac = 0;
    if (pll_trim_frac_for(t->whole, t->own, ppm, &frac) != 0) return;
    const uint32_t was = t->reg[2];
    const uint32_t next = (was & 0xff000000u) | (frac & 0x00ffffffu);
    if (next != was) t->reg[2] = next;
}

/* Closed-loop slew-limited trim update from lead error (ahead_us - aim_us):
 * ahead > aim means panel is slower than camera -> speed up panel (+ppm);
 * ahead < aim means panel is catching up -> slow down panel (-ppm). */
static inline double pll_trim_steer(pll_trim_t *t, double err_us) {
    if (!t || t->max_ppm < 1.0) return 0.0;
    double target = t->base_ppm;
    if (fabs(err_us) > PLL_TRIM_DEAD_US) {
        const double signed_err = err_us > 0.0 ? err_us - PLL_TRIM_DEAD_US : err_us + PLL_TRIM_DEAD_US;
        t->base_ppm += signed_err * 0.002;
        if (t->base_ppm > t->max_ppm * 0.6) t->base_ppm = t->max_ppm * 0.6;
        if (t->base_ppm < -t->max_ppm * 0.6) t->base_ppm = -t->max_ppm * 0.6;
        target = t->base_ppm + signed_err * 0.12;
    }
    if (target > t->max_ppm) target = t->max_ppm;
    if (target < -t->max_ppm) target = -t->max_ppm;
    double step = target - t->cur_ppm;
    if (step > PLL_TRIM_SLEW_PPM) step = PLL_TRIM_SLEW_PPM;
    if (step < -PLL_TRIM_SLEW_PPM) step = -PLL_TRIM_SLEW_PPM;
    pll_trim_set(t, t->cur_ppm + step);
    return t->cur_ppm;
}

static inline int pll_trim_open(pll_trim_t *t) {
    if (!t) return -1;
    *t = (pll_trim_t){ 0 };
#ifdef _WIN32
    return -1;
#else
    uint32_t reg[2] = { 0 }, shift[4] = { 0 }, version = 0, rate = 0, tcxo = 0;
    if (pll_trim_read_be(PLL_TRIM_NODE "reg", reg, 2) ||
        pll_trim_read_be(PLL_TRIM_NODE "dji,reg-shift", shift, 4) ||
        pll_trim_read_be(PLL_TRIM_NODE "dji,clk-version", &version, 1) ||
        pll_trim_read_be(PLL_TRIM_NODE "dji,def-rate", &rate, 1) ||
        pll_trim_read_be(PLL_TRIM_TCXO, &tcxo, 1) ||
        version != PLL_TRIM_VERSION || !tcxo || !rate ||
        access(PLL_TRIM_NODE PLL_TRIM_FIXED, F_OK) != 0 ||
        (reg[0] & 0xfffu) || reg[1] < 16u || reg[1] > 0x10000u ||
        (shift[0] & 3u) || shift[0] > reg[1] - 16u ||
        shift[2] != shift[0] + 8u || shift[3] != shift[0] + 12u) {
        return -1;
    }
    int fd = open(PLL_TRIM_MEM, O_RDWR | O_SYNC | O_CLOEXEC);
    void *m = fd < 0 ? MAP_FAILED
                     : mmap(NULL, reg[1], PROT_READ | PROT_WRITE, MAP_SHARED, fd, (off_t)reg[0]);
    if (fd >= 0) close(fd);
    if (m == MAP_FAILED) return -1;

    volatile uint32_t *r = (volatile uint32_t *)((uint8_t *)m + shift[0]);
    const uint32_t a = r[0], f = r[2] & 0x00ffffffu;
    const uint32_t M = a & 0xfffu, N = (a >> 12) & 0x3fu, P1 = (a >> 18) & 7u, P2 = (a >> 21) & 7u;
    const double own = (N && P1 && P2) ? ((double)rate * N * P1 * P2 / (double)tcxo - (double)M) : -1.0;
    const double now = (N && P1 && P2) ? ((double)tcxo * ((double)M + (double)f / 16777216.0) / N / P1 / P2) : 0.0;
    const double span = ((double)M + own) * PLL_TRIM_BASE_PPM * 1.0e-6;
    if (!(a & PLL_TRIM_FRAC_ON) || own < span || own > 1.0 - span ||
        fabs(now / (double)rate - 1.0) > (PLL_TRIM_MAX_PPM + 100.0) * 1.0e-6) {
        munmap(m, reg[1]);
        return -1;
    }
    t->reg = r;
    t->map = m;
    t->size = reg[1];
    t->whole = (double)M;
    t->own = own;
    t->max_ppm = pll_trim_room((double)M, own);
    pll_trim_set(t, 0.0);
    return 0;
#endif
}

static inline void pll_trim_close(pll_trim_t *t) {
    if (!t) return;
    if (t->reg) pll_trim_set(t, 0.0);
#ifndef _WIN32
    if (t->map && t->size) munmap(t->map, t->size);
#endif
    *t = (pll_trim_t){ 0 };
}

#endif /* ANALOG_PLL_TRIM_H */
