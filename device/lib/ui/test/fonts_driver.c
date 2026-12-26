// SPDX-License-Identifier: AGPL-3.0-or-later
/* Host test driver for device/lib/ui/draw.c: TGF1 binary search, runtime <run>/ui/fonts
 * hot-loading/fallback, and CJK/kinsoku line wrapping (fonts.test.ts). */
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../draw.c"

static int64_t g_now_ms = 1000;
static int g_warn_count;

int64_t tgc_mono_ms(void) { return g_now_ms; }

char *tgc_join(char *out, size_t n, const char *dir, const char *name) {
    const char *root = getenv("TG_ROOT");
    snprintf(out, n, "%s%s/%s", root ? root : "", dir, name);
    return out;
}

void ui_log(tg_ui *ui, char level, const char *fmt, ...) {
    (void)ui; (void)fmt;
    if (level == 'W') g_warn_count++;
}

void ui_touch_cancel(tg_ui *ui) { (void)ui; }
void ui_pointer_anchor(tg_ui *ui) { (void)ui; }
void ui_state_pane(tg_ui *ui, const tg_ui_screen *s) { (void)ui; (void)s; }
void ui_state_message(tg_ui *ui, const char *title, const char *text) { (void)ui; (void)title; (void)text; }
void ui_state_dropdown(tg_ui *ui, const char *title, const char *const *options, int n, int current, int sel) {
    (void)ui; (void)title; (void)options; (void)n; (void)current; (void)sel;
}
void ui_state_dialog(tg_ui *ui, const char *title, const char *text, const char *ok, const char *alt, int danger, int focus) {
    (void)ui; (void)title; (void)text; (void)ok; (void)alt; (void)danger; (void)focus;
}
void ui_state_detail(tg_ui *ui, const char *title, const char *text, int first, int lines) {
    (void)ui; (void)title; (void)text; (void)first; (void)lines;
}
void ui_state_modal_end(tg_ui *ui) { (void)ui; }
int tg_ui_present(tg_ui *ui) { (void)ui; return 0; }
int tg_ui_key(tg_ui *ui, int timeout_ms) { (void)ui; (void)timeout_ms; return TG_UI_EXIT; }

static uint64_t canvas_hash(const uint32_t *px) {
    uint64_t h = 14695981039346656037ULL;
    for (size_t i = 0; i < (size_t)TG_UI_W * TG_UI_H; i++) {
        h ^= px[i];
        h *= 1099511628211ULL;
    }
    return h;
}

static void unescape_nl(char *s) {
    char *r = s, *w = s;
    while (*r) {
        if (r[0] == '\\' && r[1] == 'n') { *w++ = '\n'; r += 2; }
        else *w++ = *r++;
    }
    *w = 0;
}

int main(int argc, char **argv) {
    if (argc < 2) return 2;
    tg_ui *ui = calloc(1, sizeof *ui);
    if (!ui) return 1;
    ui->px = calloc((size_t)TG_UI_W * TG_UI_H, 4);
    ui->clip = (ui_box){ 0, 0, TG_UI_W, TG_UI_H };
    if (!ui->px || ui_fonts_load(ui, argv[1]) < 0) {
        puts("load_failed");
        ui_fonts_free(ui);
        free(ui->px);
        free(ui);
        return 1;
    }

    char line[4096];
    setvbuf(stdout, NULL, _IOLBF, 0);
    while (fgets(line, sizeof line, stdin)) {
        size_t len = strlen(line);
        while (len && (line[len - 1] == '\n' || line[len - 1] == '\r')) line[--len] = 0;
        if (!len) continue;
        if (!strncmp(line, "clock ", 6)) {
            g_now_ms = strtoll(line + 6, NULL, 10);
            printf("clock=%lld\n", (long long)g_now_ms);
        } else if (!strncmp(line, "sync ", 5)) {
            int force = atoi(line + 5);
            int changed = ui_fonts_sync(ui, force);
            printf("sync=%d ovr=%d%d%d%d%d gen=%u warns=%d\n", changed,
                   ui->font_ovr[0], ui->font_ovr[1], ui->font_ovr[2], ui->font_ovr[3], ui->font_ovr[4],
                   ui->font_gen, g_warn_count);
        } else if (!strncmp(line, "in_pane ", 8)) {
            ui->in_pane = atoi(line + 8);
            printf("in_pane=%d\n", ui->in_pane);
        } else if (!strncmp(line, "info ", 5)) {
            int slot = atoi(line + 5);
            const ui_font *f = active_font(ui, slot);
            printf("info=%d sorted=%d count=%d line_h=%d ovr=%d\n", slot, f->sorted, f->count, f->line_h, ui->font_ovr[slot]);
        } else if (!strncmp(line, "load_one ", 9)) {
            ui_font tmp = { 0 };
            int rc = load_font(&tmp, line + 9);
            printf("load_one=%d sorted=%d count=%d line_h=%d\n", rc, tmp.sorted, tmp.count, tmp.line_h);
            free_font(&tmp);
        } else if (!strncmp(line, "glyph ", 6)) {
            int slot = 0;
            unsigned cp = 0;
            sscanf(line + 6, "%d %x", &slot, &cp);
            glyph_t g = { 0 };
            const ui_font *f = active_font(ui, slot);
            int rc = glyph(f, cp, &g);
            unsigned pix = (rc == 0 && g.w && g.h) ? f->data[g.off] : 0;
            printf("glyph=%d w=%u h=%u adv=%u pix=%u\n", rc, g.w, g.h, g.adv, pix);
        } else if (!strncmp(line, "width ", 6)) {
            int slot = atoi(line + 6);
            char *sp = strchr(line + 6, ' ');
            const char *txt = sp ? sp + 1 : "";
            printf("width=%d\n", tg_ui_text_width(ui, slot, txt));
        } else if (!strncmp(line, "pane ", 5)) {
            const char *txt = line + 5;
            tg_ui_tab tab = { .label = "Home" };
            tg_ui_item items[2] = {
                { .kind = TG_ITEM_ACTION, .label = "First" },
                { .kind = TG_ITEM_ACTION, .label = txt },
            };
            tg_ui_screen s = { .tabs = &tab, .ntabs = 1, .tab = 0, .focus = 1,
                               .head = { .title = txt }, .items = items, .n = 2, .sel = 0 };
            tg_ui_pane(ui, &s);
            printf("pane=%016llx ok=%d ovr=%d\n", (unsigned long long)canvas_hash(ui->px), ui->pane_ok, ui->font_ovr[0]);
        } else if (!strncmp(line, "wrap_lines ", 11)) {
            int slot = 0, max_w = 0, off = 0;
            sscanf(line + 11, "%d %d %n", &slot, &max_w, &off);
            char *txt = line + 11 + off;
            unescape_nl(txt);
            char out[3][160];
            int n = 0;
            wrap_lines(ui, slot, txt, max_w, out, &n);
            printf("wrap_lines=%d", n);
            for (int i = 0; i < n; i++) printf("|%s", out[i]);
            putchar('\n');
        } else if (!strncmp(line, "wrap_all ", 9)) {
            int slot = 0, max_w = 0, off = 0;
            sscanf(line + 9, "%d %d %n", &slot, &max_w, &off);
            char *txt = line + 9 + off;
            unescape_nl(txt);
            int start[DETAIL_LINES], l[DETAIL_LINES];
            int n = wrap_all(ui, slot, txt, max_w, start, l);
            printf("wrap_all=%d", n);
            for (int i = 0; i < n; i++) printf("|%.*s", l[i], txt + start[i]);
            putchar('\n');
        }
    }

    ui_fonts_free(ui);
    free(ui->px);
    free(ui);
    return 0;
}
