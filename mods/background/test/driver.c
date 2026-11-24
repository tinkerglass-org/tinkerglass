/* Host driver for the background mod's generator and choice. stdin, one
 * tab-separated command per line; every answer ends with "--":
 *   presets                         "<name>\t<slug>" for every preset
 *   write <preset> <file> [w h]     the JPEG the goggles get; "ok <bytes> <ms>"
 *   rgb <preset> <file> [w h]       the same picture as raw RGB, before encoding
 *   decide <picture> <enabled> <mine 0|1>
 *                                   a preset's slug, "mine" or "stock";
 *                                   "-" for a setting that is not set
 *   cache <preset>                  the drawn preset's file name
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "../choice.h"
#include "../gen.h"
#include "../jpeg.h"

static const char *what(int c) {
    return c == BG_STOCK ? "stock" : c == BG_MINE ? "mine" : bg_preset_slug(c);
}

static const char *opt(const char *s) { return s && strcmp(s, "-") ? s : NULL; }

static double now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

int main(void) {
    char line[1024];
    while (fgets(line, sizeof line, stdin)) {
        line[strcspn(line, "\n")] = 0;
        char *f[6] = { line };
        for (int i = 1; i < 6 && f[i - 1]; i++) {
            char *t = strchr(f[i - 1], '\t');
            if (t) { *t = 0; f[i] = t + 1; }
        }
        if (!strcmp(f[0], "presets")) {
            for (int p = 0; bg_preset_name(p); p++) printf("%s\t%s\n", bg_preset_name(p), bg_preset_slug(p));
        } else if ((!strcmp(f[0], "write") || !strcmp(f[0], "rgb")) && f[2]) {
            int p = bg_preset_find(f[1]);
            int w = f[3] && f[4] ? atoi(f[3]) : BG_W, h = f[3] && f[4] ? atoi(f[4]) : BG_H;
            int fd = open(f[2], O_WRONLY | O_CREAT | O_TRUNC, 0644);
            double t0 = now_ms();
            int r = -1;
            if (fd >= 0 && !strcmp(f[0], "write")) r = bg_write(fd, p, w, h);
            else if (fd >= 0) {
                bg_gen *g = bg_gen_new(p, w, h);
                unsigned char *buf = malloc((size_t)w * JPG_STRIP * 3);
                if (g && buf) {
                    r = 0;
                    for (int y = 0; y < h; y += JPG_STRIP) {
                        int n = h - y < JPG_STRIP ? h - y : JPG_STRIP;
                        bg_gen_rows(g, y, n, buf);
                        if (write(fd, buf, (size_t)w * n * 3) != (ssize_t)((size_t)w * n * 3)) r = -1;
                    }
                }
                free(buf);
                bg_gen_free(g);
            }
            double ms = now_ms() - t0;
            off_t size = fd >= 0 ? lseek(fd, 0, SEEK_END) : -1;
            if (fd >= 0) close(fd);
            if (r == 0) printf("ok %lld %.0f\n", (long long)size, ms);
            else printf("error\n");
        } else if (!strcmp(f[0], "decide") && f[3]) {
            printf("%s\n", what(bg_decide(opt(f[1]), opt(f[2]), atoi(f[3]))));
        } else if (!strcmp(f[0], "cache") && f[1]) {
            char name[64];
            bg_cache_name(bg_preset_find(f[1]), name, sizeof name);
            printf("%s\n", name);
        }
        printf("--\n");
        fflush(stdout);
    }
    return 0;
}
