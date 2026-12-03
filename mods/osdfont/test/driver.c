/* Host driver for the osdfont mod's file checks and pixel preparation (tgf.h). stdin, one
 * tab-separated command per line; every answer ends with "--":
 *   slots                          "<desc>\t<file>\t<w>\t<h>\t<bytes>" for every slot
 *   check <file> <w> <h>           "ok <flags>" or "err <code> <message>" for that file
 *   prepare <flags> <hex BGRA>     the pixels as the mod hands them to EW, in hex
 *   premultiply <hex BGRA>         straight to premultiplied, in hex
 *   unpremultiply <hex BGRA>       premultiplied to straight, in hex
 *   blit <w> <h> <pitch_x> <pitch_y>
 *                                  copies a patterned sheet into a padded buffer: "ok" (rows
 *                                  copied, padding untouched), "refused" or "bad"
 *   ewpremultiplied                1 or 0: TGF_EW_PREMULTIPLIED
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../tgf.h"

static size_t unhex(const char *s, unsigned char *out, size_t max) {
    size_t n = 0;
    while (s[0] && s[1] && n < max) {
        unsigned v;
        if (sscanf(s, "%2x", &v) != 1) break;
        out[n++] = (unsigned char)v;
        s += 2;
    }
    return n;
}

static void puthex(const unsigned char *p, size_t n) {
    for (size_t i = 0; i < n; i++) printf("%02x", p[i]);
    printf("\n");
}

static void check(const char *path, int w, int h) {
    FILE *f = fopen(path, "rb");
    if (!f) { printf("err -1 cannot open\n"); return; }
    size_t cap = tgf_file_size(w, h) + 2, len = 0;     /* +2: notice a longer file */
    unsigned char *buf = malloc(cap);
    if (buf) len = fread(buf, 1, cap, f);
    fclose(f);
    uint32_t flags = 0;
    int e = buf ? tgf_check(buf, len, w, h, &flags) : -1;
    if (e) printf("err %d %s\n", e, tgf_strerror(e));
    else printf("ok %u\n", (unsigned)flags);
    free(buf);
}

static const char *blit(int w, int h, int pitch_x, int pitch_y) {
    size_t sn = (size_t)w * h * 4, dn = (size_t)(pitch_y > 0 ? pitch_y : 1) * h + 64;
    unsigned char *src = malloc(sn), *dst = malloc(dn);
    const char *res = "ok";
    for (size_t i = 0; i < sn; i++) src[i] = (unsigned char)(i * 7 + 3);
    memset(dst, 0xEE, dn);
    if (tgf_blit(dst, pitch_x, pitch_y, src, w, h) < 0) res = "refused";
    else
        for (int y = 0; y < h && !strcmp(res, "ok"); y++) {
            if (memcmp(dst + (size_t)y * pitch_y, src + (size_t)y * w * 4, (size_t)w * 4)) res = "bad";
            for (int x = w * 4; x < pitch_y; x++) if (dst[(size_t)y * pitch_y + x] != 0xEE) res = "bad";
        }
    free(src);
    free(dst);
    return res;
}

int main(void) {
    static char line[1 << 16];
    static unsigned char px[1 << 15];
    while (fgets(line, sizeof line, stdin)) {
        line[strcspn(line, "\n")] = 0;
        char *f[5] = { line };
        for (int i = 1; i < 5 && f[i - 1]; i++) {
            char *t = strchr(f[i - 1], '\t');
            if (t) { *t = 0; f[i] = t + 1; }
        }
        if (!strcmp(f[0], "slots")) {
            for (int s = 0; s < TGF_SLOT_COUNT; s++)
                printf("%s\t%s\t%d\t%d\t%zu\n", TGF_SLOTS[s].desc, TGF_SLOTS[s].file, TGF_SLOTS[s].w, TGF_SLOTS[s].h,
                       tgf_file_size(TGF_SLOTS[s].w, TGF_SLOTS[s].h));
        } else if (!strcmp(f[0], "check") && f[3]) {
            check(f[1], atoi(f[2]), atoi(f[3]));
        } else if (!strcmp(f[0], "prepare") && f[2]) {
            size_t n = unhex(f[2], px, sizeof px) / 4 * 4;
            tgf_prepare(px, n / 4, (uint32_t)strtoul(f[1], NULL, 10));
            puthex(px, n);
        } else if (!strcmp(f[0], "premultiply") && f[1]) {
            size_t n = unhex(f[1], px, sizeof px) / 4 * 4;
            tgf_premultiply(px, n / 4);
            puthex(px, n);
        } else if (!strcmp(f[0], "unpremultiply") && f[1]) {
            size_t n = unhex(f[1], px, sizeof px) / 4 * 4;
            tgf_unpremultiply(px, n / 4);
            puthex(px, n);
        } else if (!strcmp(f[0], "blit") && f[4]) {
            printf("%s\n", blit(atoi(f[1]), atoi(f[2]), atoi(f[3]), atoi(f[4])));
        } else if (!strcmp(f[0], "ewpremultiplied")) {
            printf("%d\n", TGF_EW_PREMULTIPLIED);
        }
        printf("--\n");
        fflush(stdout);
    }
    return 0;
}
