// SPDX-License-Identifier: AGPL-3.0-or-later
/* The real channel app against a temporary data directory and a mock popup. */
#include <assert.h>
#include "../gen/tg_analog_contract.h"
#undef TG_RECEIVER_LAYOUT
#define TG_RECEIVER_LAYOUT 2
#define main channels_main
#include "../channels.c"
#undef main

static int input[4], index_key, selected, searches;
tg_ui *tg_ui_open_popup(const char *app) { return (tg_ui *)app; }
void tg_ui_close(tg_ui *ui) { (void)ui; }
int tg_ui_present(tg_ui *ui) { (void)ui; return 0; }
int tg_ui_key(tg_ui *ui, int timeout) {
    (void)ui; (void)timeout;
    assert(index_key < 4);
    return input[index_key++];
}
void tg_ui_pane(tg_ui *ui, const tg_ui_screen *s) {
    (void)ui;
    if (!strcmp(s->items[0].label, "Searching")) { ++searches; return; }
    if (s->sel == FIRST_CH && strstr(s->items[FIRST_CH].label, "5658 MHz")) ++selected;
}

int main(int argc, char **argv) {
    assert(argc == 2 && getenv("TG_ROOT"));
    char dir[TGC_PATH_MAX], path[TGC_PATH_MAX], buf[256];
    tgc_path(dir, sizeof dir, TG_PATH_ANALOG_DIR);
    assert(!tgc_mkdirs(dir, 0755));
    int armed = !strcmp(argv[1], "armed"), cancel = !strcmp(argv[1], "cancel");
    if (armed) assert(!tgc_write_atomic(tgc_join(path, sizeof path, dir, FILES_FLYING), "", 0, 0644));
    input[0] = cancel ? TG_UI_UP : TG_UI_OK;
    input[1] = cancel ? TG_UI_OK : TG_UI_EXIT;
    input[2] = TG_UI_BACK;
    input[3] = TG_UI_EXIT;
    assert(!channels_main(1, argv));
    assert(selected && searches == cancel);
    long n = tgc_read(tgc_join(path, sizeof path, dir, "analog.cmd"), buf, sizeof buf);
    if (armed) assert(n < 0);
    else if (cancel) assert(n > 0 && !strcmp(buf, "search all\nset-mode digital\n"));
    else assert(n > 0 && !strcmp(buf, "set-mode analog band R ch 1 freq 5658\n"));
    const char status[] = "state=searching\n";
    assert(!tgc_write_atomic(tgc_join(path, sizeof path, dir, "analog.status"), status, sizeof status-1, 0644));
    assert(!search_active(dir, 1, 41000));
    int fd = open(tgc_join(path, sizeof path, dir, "service.lock"), O_RDWR | O_CREAT, 0600);
    assert(fd >= 0 && !flock(fd, LOCK_EX));
    assert(search_active(dir, 1, 41000));
    assert(!search_active(dir, 1, 900000));
    close(fd);
    assert(!search_active(dir, 1, 41000));
    scan_t sc;
    list_t l;
    conf_t c;
    conf_load(&c, "locked=1\nband=R\nchannel=4\nfreq_mhz=5806\n");
    assert(!scan_load(&sc, "R 1 5658 0x09a8 99.00 -30 1\n"));
    assert(scan_load(&sc, "R 1 5658 0x09a8 91.00 NA 0\nA 2 5845 0x0 92.00 NA 1\n") == 2);
    list_build(&l, &sc, &c, 1);
    assert(l.n == 3 && l.row[0].freq == 5806);
    int r1 = 0;
    for (int i=0; i < l.n; i++) if (l.row[i].freq == 5658) {
        assert(!l.row[i].hit && l.row[i].rms == 9100);
        r1++;
    }
    assert(r1 == 1);
    return 0;
}
