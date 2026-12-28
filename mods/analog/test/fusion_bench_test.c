// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * fusion_bench_test.c — Objective A/B benchmark & regression suite for the
 * unified G3 Fusion Analog Decoder (Tinkerglass + Raven merged DSP).
 *
 * Compares Baseline Tinkerglass vs Merged G3 Fusion on 6 synthetic RF scenarios:
 *   1. Mixed FM 2pi clicks + single-sample phase impulses (Hybrid vs Impulses vs Spikes vs Off)
 *   2. Corrupted / dropped colour bursts in NTSC & PAL (SmartColor flywheel vs legacy 2-line)
 *   3. Modern 0 IRE FPV camera shadow preservation (Auto NTSC setup vs fixed 7.5 IRE)
 *   4. Weak long-range Gaussian RF noise (SNR-adaptive 7-tap Gaussian PQ vs PQ Off)
 *   5. One-sided multi-line back-porch burst immunity (Field IQM steady_black vs Off)
 *   6. Smooth 4-antenna fading crossover phase continuity (upgraded M2M4 mrc4.c)
 */
#include "../view/fm_cvbs_demod.c"
#include "../view/mrc4.h"
#include "../view/iq_pack.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define FS      15360000.0
#define FSC_N   (1e6 * 315.0 / 88.0)
#define FSC_P   4433618.75
#define LINE_N  (227.5 / FSC_N)
#define LINE_P  64e-6
#define FIELD_N (262.5 * LINE_N)
#define FIELD_P (312.5 * LINE_P)

static int fails;
#define CHECK(c, ...) do { if (!(c)) { fails++; printf("FAIL %s: ", #c); printf(__VA_ARGS__); puts(""); } } while (0)

static uint32_t rng = 0x51a7c0deu;
static uint32_t rnd(void) { rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5; return rng; }
static double gauss(void) {
    const double u1 = ((rnd() & 0xffffffu) + 1.0) / 16777217.0;
    const double u2 = (rnd() & 0xffffffu) / 16777216.0;
    return sqrt(-2.0 * log(u1)) * cos(2.0 * M_PI * u2);
}

static fm_cvbs_demod_t D;

typedef struct {
    int pal;
    int setup_zero;     /* 1 = modern 0 IRE FPV cam, 0 = broadcast 7.5 IRE */
    int color_bars;     /* 1 = saturated colour bars, 0 = step bars, 2 = smooth gradient + boxes */
    double sigma;       /* AWGN phase noise (rad) */
    int clicks;         /* permanent FM click every N samples */
    int impulses;       /* phase impulse every N samples */
    int burst_hit_mod;  /* corrupt colour burst on every Nth line */
    int porch_burst;    /* one-sided +100 click burst in back porch on lines 40..70 */
} scen_t;

static double scene_ire(const scen_t *sc, double t, double *out_us) {
    const double fsc = sc->pal ? FSC_P : FSC_N;
    const double line = sc->pal ? LINE_P : LINE_N;
    const double field = sc->pal ? FIELD_P : FIELD_N;
    const double tf = fmod(t, field), h = fmod(t, line), us = h * 1e6;
    const double wt = 2.0 * M_PI * fsc * t;
    if (out_us) *out_us = us;
    if (tf < 3.0 * line) return fmod(tf, line * 0.5) < 27.1e-6 ? -40.0 : 0.0;
    if (us < 4.7) return -40.0;
    const long lno = (long)(t / line);
    const double v = sc->pal && (lno & 1) ? -1.0 : 1.0;
    if (us > 5.6 && us < 7.8) {
        if (sc->burst_hit_mod && (lno % sc->burst_hit_mod) == 0) {
            /* Severe phase-flipped / noisy burst corruption */
            return sc->pal ? 35.0 * (cos(wt) + v * sin(wt)) : 35.0 * cos(wt);
        }
        return sc->pal ? 21.4 * (-cos(wt) - v * sin(wt)) / sqrt(2.0) : -20.0 * cos(wt);
    }
    const int first = sc->pal ? 23 : 20;
    if (tf < first * line || us < 10.5 || us > 62.0) return 0.0;
    if (sc->setup_zero) {
        /* Modern 0 IRE FPV camera: dark shadows (0, 3, 6, 12 IRE) + mid + bright bars */
        const int seg = (int)((us - 10.5) / 8.5);
        static const double lv[6] = { 0.0, 3.0, 6.0, 12.0, 48.0, 88.0 };
        return lv[seg < 0 ? 0 : seg > 5 ? 5 : seg];
    }
    if (sc->color_bars == 1) {
        return 45.0 + 28.0 * (cos(2.1) * cos(wt) - v * sin(2.1) * sin(wt));
    }
    if (sc->color_bars == 2) {
        /* Realistic smooth terrain gradient + mid-size obstacles (good for SNR-adaptive PQ) */
        const double x = (us - 10.5) / 51.5;
        return 25.0 + 45.0 * (0.5 + 0.5 * sin(2.0 * M_PI * 2.0 * x));
    }
    /* Crisp step bars */
    return ((int)(us / 4.0) & 1) ? 72.0 : 22.0;
}

typedef struct {
    uint8_t r[240][640], g[240][640], b[240][640];
} frame_rgb_t;

static frame_rgb_t g_ref, g_a, g_b;

static void run_demod(const scen_t *sc, int despike, int smart_color, int adaptive_pq,
                      int ntsc_setup, int steady_black, int nfields, frame_rgb_t *out,
                      float *out_snr_db, int *out_pq_step, int *out_grey_rows, double *out_chroma_err,
                      const frame_rgb_t *ref) {
    fm_cvbs_init(&D, 15360000u, 1);
    D.despike = despike;
    D.smart_color = smart_color;
    D.adaptive_pq = adaptive_pq;
    D.ntsc_setup = ntsc_setup;
    D.steady_black = steady_black;

    static uint8_t buf[4096];
    double phase = 0.0;
    int field = 0, offset = 0;
    rng = 0x2468ace1u;

    int grey_rows = 0, total_rows = 0;
    double cerr_sum = 0.0;
    long cerr_n = 0;
    const int warm = nfields > 12 ? nfields - 6 : nfields - 2;

    for (long n = 0; field < nfields; ) {
        for (int i = 0; i < 4096; i++, n++) {
            double us = 0.0;
            const double t = n / FS;
            phase += -0.3 + (0.858 / 40.0) * scene_ire(sc, t, &us);
            if (sc->clicks && rnd() % (uint32_t)sc->clicks == 0 && us > 12.0 && us < 60.0)
                offset += (rnd() & 1 ? 1 : -1) * (85 + (int)(rnd() % 36));
            if (sc->porch_burst) {
                const double line = sc->pal ? LINE_P : LINE_N;
                const double fld = sc->pal ? FIELD_P : FIELD_N;
                const int fline = (int)(fmod(t, fld) / line);
                if (fline >= 40 && fline <= 70 && fabs(us - 6.9) < 0.5 / FS * 1e6)
                    offset += 100; /* one-sided positive back-porch burst! */
            }
            int imp = 0;
            if (sc->impulses && rnd() % (uint32_t)sc->impulses == 0 && us > 12.0 && us < 60.0)
                imp = (rnd() & 1 ? 1 : -1) * (65 + (int)(rnd() % 45));
            const double noise = sc->sigma > 0.0 ? sc->sigma * gauss() : 0.0;
            buf[i] = (uint8_t)((int)lround((phase + noise) * 256.0 / (2.0 * M_PI)) + offset + imp);
        }
        if (fm_cvbs_process_phase8(&D, buf, 4096u) > 0) {
            if (field >= warm) {
                for (int y = 16; y < 224; y++) {
                    long sr = 0, sg = 0, sb = 0;
                    for (int x = 160; x < 480; x++) {
                        const uint32_t p = D.fb[y * CVBS_OUT_W + x];
                        sr += (p >> 16) & 255; sg += (p >> 8) & 255; sb += p & 255;
                    }
                    const int mr = (int)(sr / 320), mg = (int)(sg / 320), mb = (int)(sb / 320);
                    if (abs(mr - mg) <= 6 && abs(mg - mb) <= 6) grey_rows++;
                    total_rows++;
                    if (ref) {
                        const double dr = (double)mr - (double)ref->r[y][320];
                        const double dg = (double)mg - (double)ref->g[y][320];
                        const double db = (double)mb - (double)ref->b[y][320];
                        cerr_sum += (dr * dr + dg * dg + db * db) / 3.0;
                        cerr_n++;
                    }
                }
            }
            if (field == nfields - 1 && out) {
                for (int y = 0; y < 240; y++) {
                    for (int x = 0; x < 640; x++) {
                        const uint32_t p = D.fb[y * CVBS_OUT_W + x];
                        out->r[y][x] = (uint8_t)((p >> 16) & 255);
                        out->g[y][x] = (uint8_t)((p >> 8) & 255);
                        out->b[y][x] = (uint8_t)(p & 255);
                    }
                }
            }
            field++;
        }
    }
    if (out_snr_db) *out_snr_db = D.est_snr_db;
    if (out_pq_step) *out_pq_step = tg_pq_luma_step(&D.pq, D.adaptive_pq);
    if (out_grey_rows) *out_grey_rows = total_rows ? (grey_rows * 1000 / total_rows) : 0; /* per mille */
    if (out_chroma_err) *out_chroma_err = cerr_n ? sqrt(cerr_sum / (double)cerr_n) : 0.0;
}

static double luma_psnr(const frame_rgb_t *a, const frame_rgb_t *ref, int *out_bad_px) {
    double mse = 0.0;
    long n = 0;
    int bad = 0;
    for (int y = 16; y < 224; y++) {
        for (int x = 40; x < 600; x++) {
            const int d = (int)a->g[y][x] - (int)ref->g[y][x];
            mse += (double)(d * d);
            if (abs(d) > 8) bad++;
            n++;
        }
    }
    if (out_bad_px) *out_bad_px = bad;
    mse /= (double)n;
    return mse > 1e-6 ? 10.0 * log10(255.0 * 255.0 / mse) : 99.0;
}

/* 1. Dual-Stage Hybrid Declicker (mixed FM threshold clicks + phase impulses) */
static void bench_hybrid_declick(void) {
    const scen_t clean = { 0 };
    run_demod(&clean, CVBS_CLICK_OFF, 1, CVBS_PQ_OFF, CVBS_SETUP_75, 1, 16, &g_ref, NULL, NULL, NULL, NULL, NULL);

    /* Clean signal with Hybrid must not alter sharp edges */
    int bad_clean = 0;
    run_demod(&clean, CVBS_CLICK_HYBRID, 1, CVBS_PQ_AUTO, CVBS_SETUP_75, 1, 16, &g_a, NULL, NULL, NULL, NULL, NULL);
    const double psnr_clean = luma_psnr(&g_a, &g_ref, &bad_clean);
    printf("[1] Hybrid clean check: PSNR %.2f dB, bad_px=%d\n", psnr_clean, bad_clean);
    CHECK(bad_clean == 0, "Hybrid must leave clean edges untouched: bad_px=%d", bad_clean);

    /* Mixed RF stress: BOTH 2pi clicks AND phase impulses */
    const scen_t mixed = { .clicks = 2000, .impulses = 1500 };
    int bad_off = 0, bad_spk = 0, bad_imp = 0, bad_hyb = 0;
    run_demod(&mixed, CVBS_CLICK_OFF,      1, CVBS_PQ_OFF, CVBS_SETUP_75, 1, 16, &g_a, NULL, NULL, NULL, NULL, NULL);
    const double p_off = luma_psnr(&g_a, &g_ref, &bad_off);
    run_demod(&mixed, CVBS_CLICK_SPIKES,   1, CVBS_PQ_OFF, CVBS_SETUP_75, 1, 16, &g_a, NULL, NULL, NULL, NULL, NULL);
    const double p_spk = luma_psnr(&g_a, &g_ref, &bad_spk);
    run_demod(&mixed, CVBS_CLICK_IMPULSES, 1, CVBS_PQ_OFF, CVBS_SETUP_75, 1, 16, &g_a, NULL, NULL, NULL, NULL, NULL);
    const double p_imp = luma_psnr(&g_a, &g_ref, &bad_imp);
    run_demod(&mixed, CVBS_CLICK_HYBRID,   1, CVBS_PQ_OFF, CVBS_SETUP_75, 1, 16, &g_b, NULL, NULL, NULL, NULL, NULL);
    const double p_hyb = luma_psnr(&g_b, &g_ref, &bad_hyb);

    printf("[1] Mixed clicks+impulses:\n"
           "    Off:            PSNR %.2f dB, bad_px=%d\n"
           "    Single spikes:  PSNR %.2f dB, bad_px=%d\n"
           "    Phase impulses: PSNR %.2f dB, bad_px=%d\n"
           "    HYBRID FUSION:  PSNR %.2f dB, bad_px=%d  (gain vs Impulses: %+.2f dB, vs Spikes: %+.2f dB)\n",
           p_off, bad_off, p_spk, bad_spk, p_imp, bad_imp, p_hyb, bad_hyb, p_hyb - p_imp, p_hyb - p_spk);
    CHECK(p_hyb > p_imp + 1.5 && p_hyb > p_spk + 1.5, "Hybrid must beat both Impulses (%.2f) and Spikes (%.2f): got %.2f", p_imp, p_spk, p_hyb);
    CHECK(bad_hyb < bad_imp / 2 && bad_hyb < bad_spk / 2, "Hybrid bad_px (%d) must be < half of Impulses (%d) & Spikes (%d)", bad_hyb, bad_imp, bad_spk);
}

/* 2. SmartColor + 2nd-Order Burst Flywheel vs Legacy raw 2-line burst */
static void bench_smart_color(void) {
    for (int pal = 0; pal <= 1; pal++) {
        const scen_t clean = { .pal = pal, .color_bars = 1, .sigma = 0.03 };
        run_demod(&clean, CVBS_CLICK_HYBRID, 1, CVBS_PQ_OFF, CVBS_SETUP_75, 1, 16, &g_ref, NULL, NULL, NULL, NULL, NULL);

        const scen_t hits = { .pal = pal, .color_bars = 1, .sigma = 0.05, .burst_hit_mod = 8 };
        int grey_leg = 0, grey_sc = 0;
        double err_leg = 0.0, err_sc = 0.0;
        run_demod(&hits, CVBS_CLICK_HYBRID, 0, CVBS_PQ_OFF, CVBS_SETUP_75, 1, 18, &g_a, NULL, NULL, &grey_leg, &err_leg, &g_ref);
        run_demod(&hits, CVBS_CLICK_HYBRID, 1, CVBS_PQ_OFF, CVBS_SETUP_75, 1, 18, &g_b, NULL, NULL, &grey_sc,  &err_sc,  &g_ref);

        printf("[2] %s burst corruption (1 in 8 lines):\n"
               "    Legacy raw 2-line: grey=%.1f%%, chroma_rmse=%.2f\n"
               "    SMARTCOLOR FLYWHEEL: grey=%.1f%%, chroma_rmse=%.2f\n",
               pal ? "PAL" : "NTSC", grey_leg / 10.0, err_leg, grey_sc / 10.0, err_sc);
        CHECK(grey_sc <= 10 && grey_leg >= 100, "%s SmartColor grey=%d pm vs legacy %d pm", pal ? "PAL" : "NTSC", grey_sc, grey_leg);
        CHECK(err_sc < err_leg * 0.5, "%s SmartColor chroma RMSE %.2f must be < 0.5x legacy %.2f", pal ? "PAL" : "NTSC", err_sc, err_leg);
    }
}

/* 3. Modern 0 IRE FPV Camera Black Setup (Auto vs Fixed 7.5 IRE) */
static void bench_ntsc_setup(void) {
    const scen_t cam0 = { .setup_zero = 1 };
    run_demod(&cam0, CVBS_CLICK_HYBRID, 1, CVBS_PQ_OFF, CVBS_SETUP_75,   1, 40, &g_a, NULL, NULL, NULL, NULL, NULL);
    run_demod(&cam0, CVBS_CLICK_HYBRID, 1, CVBS_PQ_OFF, CVBS_SETUP_AUTO, 1, 40, &g_b, NULL, NULL, NULL, NULL, NULL);

    /* Sample dark shadow bar at 6 IRE (segment 2: ~x = 220..260) and 3 IRE (segment 1: ~x = 135..175) */
    int a_s1 = 0, a_s2 = 0, b_s1 = 0, b_s2 = 0;
    for (int y = 80; y < 160; y++) {
        a_s1 += g_a.g[y][155]; a_s2 += g_a.g[y][240];
        b_s1 += g_b.g[y][155]; b_s2 += g_b.g[y][240];
    }
    a_s1 /= 80; a_s2 /= 80; b_s1 /= 80; b_s2 /= 80;
    printf("[3] Modern 0 IRE FPV camera shadows (3 IRE / 6 IRE bars):\n"
           "    Fixed 7.5 IRE: bar1=%d, bar2=%d (crushed!)\n"
           "    AUTO SETUP:    bar1=%d, bar2=%d (preserved, detected setup=%.4f)\n",
           a_s1, a_s2, b_s1, b_s2, D.ntsc_black.black);
    CHECK(a_s1 <= 1 && a_s2 <= 1, "Fixed 7.5 IRE expected to crush 3/6 IRE bars: %d %d", a_s1, a_s2);
    CHECK(b_s2 >= 12 && b_s2 > b_s1 + 4, "Auto NTSC setup must preserve 3/6 IRE shadows: %d / %d", b_s1, b_s2);
}

/* 4. SNR-Adaptive Picture Quality (low-SNR weak RF vs clean) */
static void bench_adaptive_pq(void) {
    const scen_t clean = { .color_bars = 2, .sigma = 0.0 };
    float snr_clean = 0.0f; int step_clean = -1;
    run_demod(&clean, CVBS_CLICK_HYBRID, 1, CVBS_PQ_AUTO, CVBS_SETUP_75, 1, 16, &g_ref, &snr_clean, &step_clean, NULL, NULL, NULL);

    const scen_t noisy = { .color_bars = 2, .sigma = 0.26 };
    float snr_off = 0.0f, snr_auto = 0.0f;
    int step_off = -1, step_auto = -1, bad_off = 0, bad_auto = 0;
    run_demod(&noisy, CVBS_CLICK_HYBRID, 1, CVBS_PQ_OFF,  CVBS_SETUP_75, 1, 20, &g_a, &snr_off,  &step_off,  NULL, NULL, NULL);
    const double p_off = luma_psnr(&g_a, &g_ref, &bad_off);
    run_demod(&noisy, CVBS_CLICK_HYBRID, 1, CVBS_PQ_AUTO, CVBS_SETUP_75, 1, 20, &g_b, &snr_auto, &step_auto, NULL, NULL, NULL);
    const double p_auto = luma_psnr(&g_b, &g_ref, &bad_auto);

    printf("[4] SNR-Adaptive PQ:\n"
           "    Clean signal: SNR=%.1f dB, pq_step=%d (must be 0 = zero softening)\n"
           "    Noisy link:   SNR=%.1f dB, pq_step=%d | PQ Off PSNR=%.2f dB -> PQ Auto PSNR=%.2f dB (%+.2f dB)\n",
           snr_clean, step_clean, snr_auto, step_auto, p_off, p_auto, p_auto - p_off);
    CHECK(snr_clean >= 36.0f && step_clean == 0, "Clean signal must keep pq_step=0 (got snr=%.1f step=%d)", snr_clean, step_clean);
    CHECK(step_auto >= 3 && p_auto > p_off + 1.0, "Adaptive PQ must engage (step=%d) and beat Off by >1 dB (%.2f vs %.2f)", step_auto, p_auto, p_off);
}

/* 5. One-sided multi-line back-porch noise burst immunity (Field IQM steady_black) */
static void bench_porch_burst(void) {
    const scen_t clean = { 0 };
    run_demod(&clean, CVBS_CLICK_OFF, 1, CVBS_PQ_OFF, CVBS_SETUP_75, 1, 14, &g_ref, NULL, NULL, NULL, NULL, NULL);
    const scen_t burst = { .porch_burst = 1 };
    run_demod(&burst, CVBS_CLICK_OFF, 1, CVBS_PQ_OFF, CVBS_SETUP_75, 0, 16, &g_a, NULL, NULL, NULL, NULL, NULL);
    run_demod(&burst, CVBS_CLICK_OFF, 1, CVBS_PQ_OFF, CVBS_SETUP_75, 1, 16, &g_b, NULL, NULL, NULL, NULL, NULL);

    /* Measure average brightness error inside the affected band (rows 20..55 of active frame) */
    double err_off = 0.0, err_on = 0.0;
    int rows = 0;
    for (int y = 20; y < 55; y++, rows++) {
        long sa = 0, sb = 0, sr = 0;
        for (int x = 60; x < 580; x++) { sa += g_a.g[y][x]; sb += g_b.g[y][x]; sr += g_ref.g[y][x]; }
        err_off += fabs((double)(sa - sr) / 520.0);
        err_on  += fabs((double)(sb - sr) / 520.0);
    }
    err_off /= rows; err_on /= rows;
    printf("[5] One-sided 30-line back-porch burst: steady_black Off=%.2f -> IQM On=%.2f\n", err_off, err_on);
    CHECK(err_off > 3.0 && err_on < 1.5, "Field IQM steady_black must reject one-sided burst: %.2f -> %.2f", err_off, err_on);
}

/* 6. Smooth 4-antenna fading crossover phase continuity (upgraded M2M4 mrc4.c) */
static void bench_mrc4_continuity(void) {
    static uint8_t lut[IQP_LUT_SIZE];
    iqp_build_phase_lut(lut);
    mrc4_t m;
    mrc4_reset(&m);
    const int FR = 4096, NFR = 24;
    static int8_t buf[8 * 4096];
    static uint8_t ph[4096];
    double phi = 0.0;
    int max_seam = 0;
    uint8_t prev = 0;
    for (int f = 0; f < NFR; f++) {
        /* Smooth dominance handoff from ant 0 (phase 0) to ant 1 (phase +2.1 rad) */
        const double u = (double)f / (double)(NFR - 1);
        const double a0 = 90.0 * (1.0 - 0.85 * u);
        const double a1 = 90.0 * (0.15 + 0.85 * u);
        for (int k = 0; k < FR; k++) {
            phi += 2.0 * M_PI * 1.5e6 / FS;
            buf[8 * k + 0] = (int8_t)lround(a0 * cos(phi));
            buf[8 * k + 1] = (int8_t)lround(a0 * sin(phi));
            buf[8 * k + 2] = (int8_t)lround(a1 * cos(phi + 2.1));
            buf[8 * k + 3] = (int8_t)lround(a1 * sin(phi + 2.1));
            buf[8 * k + 4] = buf[8 * k + 5] = buf[8 * k + 6] = buf[8 * k + 7] = 0;
        }
        mrc4_phase(&m, buf, FR, lut, ph);
        if (f > 0) {
            /* Expected step per sample is ~25 steps (1.5 MHz / 15.36 MHz * 256) */
            const int d = (int8_t)(uint8_t)(ph[0] - prev);
            const int err = abs(d - 25);
            if (err > max_seam) max_seam = err;
        }
        prev = ph[FR - 1];
    }
    printf("[6] 4-antenna fading crossover (120 deg shift): max inter-frame phase seam=%d / 256 turn\n", max_seam);
    CHECK(max_seam <= 10, "Phase-continuous mrc4.c must avoid phase step at antenna crossover: seam=%d", max_seam);
}

int main(void) {
    printf("=== G3 Fusion Unified Analog Decoder (Tinkerglass + Raven) A/B Benchmark ===\n");
    bench_hybrid_declick();
    bench_smart_color();
    bench_ntsc_setup();
    bench_adaptive_pq();
    bench_porch_burst();
    bench_mrc4_continuity();
    printf(fails ? "FAILED %d checks\n" : "ALL 6 G3 FUSION BENCHMARK CHECKS PASSED\n", fails);
    return fails ? 1 : 0;
}
