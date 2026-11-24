/*
 * template — the smallest useful tinkerglass mod. Copy this folder to
 * mods/<your_id>/, rename the id in mod.json and TG_MOD, then `./tg build`
 * and `./tg push <your_id>` to try it on the goggles (RAM only, gone after a
 * reboot).
 *
 * It shows the three things most mods need:
 *   - reading a setting from config/<id>.conf (edited in the web app),
 *   - interposing a libc function (here: logging when a file is opened),
 *   - adding a More-menu entry with a C callback through the menu service.
 *   (Entries that just start a binary need no C at all: see "menu" in a
 *   mod.json such as mods/pcdisplay.)
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <fcntl.h>
#include <stdarg.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

#include "tg.h"

TG_MOD("template");

static const tg_host *H;
static int g_watch;               /* setting "watch_opens" */
static int g_count;

/* (A) interpose a libc function; keep it fast, it runs on the UI's threads */
__attribute__((visibility("default"))) int open(const char *path, int flags, ...) {
    va_list ap;
    va_start(ap, flags);
    int mode = (flags & O_CREAT) ? va_arg(ap, int) : 0;
    va_end(ap);
    if (g_watch && path && strstr(path, "extern_bitmap")) TG_LOG(H, TG_DEBUG, "open %s", path);
    return (int)syscall(__NR_openat, AT_FDCWD, path, flags, mode);
}

/* (B) a menu entry with a callback */
static void on_select(void *ctx) {
    (void)ctx;
    TG_LOG(H, TG_INFO, "selected %d time(s)", ++g_count);
}

__attribute__((visibility("default"))) int tg_mod_init(const tg_host *host) {
    H = host;
    char v[8];
    g_watch = H->cfg_get(NULL, "watch_opens", v, sizeof v) > 0 && v[0] == '1';

    const tg_menu_api *menu = H->service_get(TG_SERVICE_MENU, TG_MENU_VERSION);
    if (menu) {
        tg_menu_item it = { .id = "template.hello", .label = "Template", .subtitle = "Writes a log line",
                            .on_select = on_select, .priority = 900 };
        menu->add(&it);
    }
    TG_LOG(H, TG_INFO, "ready (watch_opens=%d)", g_watch);
    return 0;
}
