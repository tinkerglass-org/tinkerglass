// SPDX-License-Identifier: AGPL-3.0-or-later
/* Generate the same line timing and colour burst as the reference test.
 * The white bar on the right lets the receiver check horizontal alignment. */
#define main colour_test_main
#include "colour_test.c"
#undef main
int main(int argc, char **argv) {
    if ((argc != 2 && argc != 3) || (strcmp(argv[1], "pal") && strcmp(argv[1], "ntsc"))) return 2;
    pal = !strcmp(argv[1], "pal");
    int osd = 0, no_vertical = 0, faded = 0;
    double chroma = 0.7;
    if (argc == 3) {
        if (!strcmp(argv[2], "grey"))
            chroma = 0;
        else if (!strcmp(argv[2], "opposite"))
            chroma = -chroma;
        else if (!pal && !strcmp(argv[2], "osd"))
            osd = 1;
        else if (!pal && !strcmp(argv[2], "horizontal"))
            no_vertical = 1;
        else if (!pal && !strcmp(argv[2], "faded"))
            faded = 1;
        else
            return 2;
    }
    bar = 1;
    double phase = 0;
    int prev = 0;
    for (long i = 0; i < 3840000; i++) {
        const double t = i / FS;
        double level = composite(t, 1, chroma);
        if (no_vertical) {
            double us = fmod(t, LINE) * 1e6;
            level = us < 4.7               ? -40
                    : us > 5.6 && us < 7.8 ? -20 * cos(2 * M_PI * FSC * t)
                    : us > 10.5 && us < 62 ? 45
                                           : 0;
        }
        if (faded && fmod(t, LINE) * 1e6 > 5.6 && fmod(t, LINE) * 1e6 < 7.8 && fmod(t, FIELD) > 3 * LINE)
            level *= .35;
        if (osd) {
            /* Stand-in for four OSD cells. An odd field starts mid-line.
             * Count complete lines so a glyph never changes row mid-stroke. */
            int field = (int)(t / FIELD), y = (int)(t / LINE) - (525 * field + 1) / 2 - 20;
            int x = (int)floor((fmod(t, LINE) * 1e6 - 9.6) * 520 / 52.4);
            int u = x >= 260 ? x - 468 : x - 20, v = y >= 120 ? y - 216 : y - 8;
            if (u >= 0 && u < 32 && v >= 0 && v < 16) {
                int on = v == 2 || v == 3 || v == 12 || v == 13 || (u >= 14 && u < 18);
                if (x >= 260 && y < 120 && (field / 3) % 2 && v >= 6 && v < 10) on = 1;
                level = on ? 95 : 10;
            }
        }
        phase += -0.3 + 0.858 / 40 * level;
        int now = (int)lround(phase * 256 / (2 * M_PI));
        putchar((uint8_t)(now - prev));
        prev = now;
    }
    return ferror(stdout);
}
