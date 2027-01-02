/* Host driver for tgc_current_dir, tgc_join bounds, tgc_legacy_data and loader host_path_for.
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../loader/loader.c"

int main(int argc, char **argv) {
    if (argc < 2) return 2;
    if (!strcmp(argv[1], "current")) {
        puts(tgc_current_dir());
        return 0;
    }
    if (!strcmp(argv[1], "join") && argc == 3) {
        char out[64];
        memset(out, 'x', sizeof out);
        char *r = tgc_join(out, sizeof out, "/data", argv[2]);
        printf("%s [%s]\n", r ? "ok" : "null", out);
        return 0;
    }
    if (!strcmp(argv[1], "legacy")) {
        int l = tgc_legacy_data();
        char out[TGC_PATH_MAX];
        tgc_path(out, sizeof out, TG_PATH_STATE "/armed");
        printf("%d %s\n", l, out);
        return 0;
    }
    if (!strcmp(argv[1], "path") && argc == 4) {
        int kind = !strcmp(argv[2], "files") ? TG_PATH_KIND_FILES :
                   !strcmp(argv[2], "config") ? TG_PATH_KIND_CONFIG :
                   !strcmp(argv[2], "data") ? TG_PATH_KIND_DATA : TG_PATH_KIND_RUN;
        int len = atoi(argv[3]);
        char *out = calloc((size_t)(len > 0 ? len : 1), 1);
        int n = host_path_for("core.display", kind, NULL, out, len);
        printf("%d %s\n", n, n >= 0 ? out : "");
        free(out);
        return 0;
    }
    if (!strcmp(argv[1], "cfg")) {
        char v[TGC_CFG_VALUE];
        int n = tgc_cfg_get("demo", "on", v, sizeof v);
        printf("%d %s\n", n, n >= 0 ? v : "");
        return 0;
    }
    return 2;
}
