// SPDX-License-Identifier: AGPL-3.0-or-later
/* Generate the same line timing and colour burst as the reference test.
 * The white bar on the right lets the receiver check horizontal alignment. */
#define main colour_test_main
#include "colour_test.c"
#undef main
int main(int argc, char **argv) {
    if ((argc != 2 && argc != 3) || (strcmp(argv[1], "pal") && strcmp(argv[1], "ntsc"))) return 2;
    pal = !strcmp(argv[1], "pal");
    double chroma = 0.7;
    if (argc == 3) {
        if (!strcmp(argv[2], "grey")) chroma = 0;
        else if (!strcmp(argv[2], "opposite")) chroma = -chroma;
        else return 2;
    }
    bar = 1;
    double phase = 0;
    int prev = 0;
    for (long i = 0; i < 3840000; i++) {
        phase += -0.3 + 0.858 / 40 * composite(i / FS, 1, chroma);
        int now = (int)lround(phase * 256 / (2*M_PI));
        putchar((uint8_t)(now - prev));
        prev = now;
    }
    return ferror(stdout);
}
