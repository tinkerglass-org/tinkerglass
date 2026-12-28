/*
 * head_gestures_daemon.c — 100 Hz IMU gesture detector & theme-aware Telemetry HUD daemon.
 *
 * Runs as an independent process outside dji_glasses ("use": ["ui"]):
 *   - Subscribes to core.hub TG_HUB_TOPIC_IMU (100 Hz MCU attitude quaternions).
 *   - Drives gesture.h DSP detector with adaptive yaw baseline and double/hold/flick filtering.
 *   - Dispatches DVR Record / Quick Mute / Real View / Console actions to head_gestures.so over
 *     the RAM command socket (/tmp/tg-head-gestures-cmd.sock).
 *   - Renders a sleek, translucent, theme-aware Telemetry HUD overlay card (and compact action
 *     toasts) via tg_ui_open_canvas() onto core.display's TG_FILE_OVERLAY while temporarily
 *     holding LOCK_EX | LOCK_NB on TG_FILE_OVERLAY_LOCK — releasing the lock immediately on hide
 *     so it never blocks or conflicts with Analog FPV's reception HUD.
 *   - Publishes daemon.state (for mod.json's toggle switch) and status (for Home card & pill).
 *
 * Usage:
 *   head_gestures_daemon toggle
 *   head_gestures_daemon start [--watch-pid <pid>]
 *   head_gestures_daemon stop
 *   head_gestures_daemon --run [--watch-pid <pid>]
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "tg_contract.h"
#include "tg_hub.h"
#include "tg_popup.h"
#include "tg_status.h"
#include "tg_ui.h"
#include "tgc.h"
#include "gesture.h"

#define HUD_W 760
#define HUD_H 218
#define TOAST_W 480
#define TOAST_H 78
#define TOAST_DURATION_MS 2200
#define SD_DCIM_PATH "/mnt/media_rw/sdcard0/DCIM"
#define SD_ROOT_PATH "/mnt/media_rw/sdcard0"

static volatile sig_atomic_t g_quit;
static void on_sig(int sig) { (void)sig; g_quit = 1; }

static char g_run_dir[256];
static char g_run_root[256];
static char g_cfg_file[256];
static char g_lock_path[300];
static char g_state_path[300];
static char g_status_path[300];
static char g_self_lines[64];

static void init_paths(void) {
    const char *root = getenv("TG_RUN_ROOT");
    const char *rdir = getenv("TG_RUN_DIR");
    const char *cfg = getenv("TG_CONFIG_FILE");
    snprintf(g_run_root, sizeof g_run_root, "%s", root && *root ? root : TG_PATH_RUN);
    if (rdir && *rdir) snprintf(g_run_dir, sizeof g_run_dir, "%s", rdir);
    else snprintf(g_run_dir, sizeof g_run_dir, "%s/head_gestures", g_run_root);
    if (cfg && *cfg) snprintf(g_cfg_file, sizeof g_cfg_file, "%s", cfg);
    else snprintf(g_cfg_file, sizeof g_cfg_file, "%s/head_gestures.conf", TG_PATH_CONFIG);

    mkdir(g_run_dir, 0771);
    snprintf(g_lock_path, sizeof g_lock_path, "%s/daemon.lock", g_run_dir);
    snprintf(g_state_path, sizeof g_state_path, "%s/daemon.state", g_run_dir);
    snprintf(g_status_path, sizeof g_status_path, "%s/%s", g_run_dir, TG_HOME_STATUS);
}

static uint64_t now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000ULL + (uint64_t)ts.tv_nsec / 1000ULL;
}

static int64_t now_ms(void) { return (int64_t)(now_us() / 1000ULL); }

/* ---- Live state from preload + real hardware telemetry -------------------- */

typedef struct {
    int connected, armed, rec, vst, muted, analog;
    int flight_s, rec_s;
    int rec_seq, rec_err, rec_action;
    int vst_seq, vst_ok, vst_open;
    int batt_soc, batt_chg, batt_temp_c, has_batt, has_batt_temp;
    int cpu_temp_c, has_cpu_temp;
    int rf_temp_c, has_rf_temp;
    int fan_rpm, fan_pct, has_fan;
    double sd_free_gb;
    int has_sd;
    int sd_is_internal;
} telemetry_t;

static int cmp_int(const void *a, const void *b) {
    int x = *(const int *)a, y = *(const int *)b;
    return (x > y) - (x < y);
}

static void read_preload_state(telemetry_t *t) {
    char p[256], buf[448];
    snprintf(p, sizeof p, "%s/%s", TG_PATH_RAM_TMP, HG_LIVE_STATE_NAME);
    if (tg_status_read(p, buf, sizeof buf) < 0) return;
    for (char *l = buf; l && *l; ) {
        char *nl = strchr(l, '\n');
        if (nl) *nl = 0;
        char *eq = strchr(l, '=');
        if (eq) {
            *eq = 0;
            int v = atoi(eq + 1);
            if (!strcmp(l, "connected")) t->connected = v;
            else if (!strcmp(l, "armed")) t->armed = v;
            else if (!strcmp(l, "rec")) t->rec = v;
            else if (!strcmp(l, "vst")) t->vst = v;
            else if (!strcmp(l, "muted")) t->muted = v;
            else if (!strcmp(l, "analog")) t->analog = v;
            else if (!strcmp(l, "flight_s")) t->flight_s = v;
            else if (!strcmp(l, "rec_s")) t->rec_s = v;
            else if (!strcmp(l, "rec_seq")) t->rec_seq = v;
            else if (!strcmp(l, "rec_err")) t->rec_err = v;
            else if (!strcmp(l, "rec_action")) t->rec_action = v;
            else if (!strcmp(l, "vst_seq")) t->vst_seq = v;
            else if (!strcmp(l, "vst_ok")) t->vst_ok = v;
            else if (!strcmp(l, "vst_open")) t->vst_open = v;
        }
        l = nl ? nl + 1 : NULL;
    }
}

static void read_hw_telemetry(telemetry_t *t) {
    /* Battery & pack temp (exact same verified source as tgd & core.settings) */
    int soc = 0, chg = 0, tc10 = 0;
    int fb = tgc_battery(&soc, &chg, &tc10);
    t->has_batt = fb >= 1;
    t->has_batt_temp = fb == 2;
    if (fb >= 1) {
        t->batt_soc = soc;
        t->batt_chg = chg;
        t->batt_temp_c = (tc10 + (tc10 < 0 ? -5 : 5)) / 10;
    }

    /* SoC CPU median temp (only when DJI's on-chip monitor start != 0) */
    t->has_cpu_temp = 0;
    char p[TGC_PATH_MAX], b[32];
    tgc_join(p, sizeof p, TG_PATH_SOC_MONITOR, "start");
    if (tgc_read(p, b, sizeof b) > 0 && atoi(b) != 0) {
        int vals[8], n = 0;
        for (; n < 8; n++) {
            char f[16];
            snprintf(f, sizeof f, "temp%d", n);
            tgc_join(p, sizeof p, TG_PATH_SOC_MONITOR, f);
            if (tgc_read(p, b, sizeof b) <= 0) break;
            vals[n] = atoi(b);
        }
        if (n > 0) {
            qsort(vals, (size_t)n, sizeof vals[0], cmp_int);
            int med = n % 2 ? vals[n / 2] : (vals[n / 2 - 1] + vals[n / 2]) / 2;
            t->cpu_temp_c = (med + 500) / 1000;
            t->has_cpu_temp = 1;
        }
    }

    /* RF temp & fan RPM from DJI system log (exact same format as core.settings) */
    char line[256];
    int rft = 0;
    t->has_rf_temp = 0;
    if (tgc_dji_report("rf_temperature_group", line, sizeof line) &&
        sscanf(line, "rf_temperature_group, %*d<-> %d", &rft) == 1 && rft != 0) {
        t->rf_temp_c = (rft + (rft < 0 ? -5 : 5)) / 10;
        t->has_rf_temp = 1;
    }

    t->has_fan = 0;
    if (tgc_dji_report("fan capture cnt[", line, sizeof line)) {
        const char *rp = strstr(line, "rpm[");
        int rpm = 0, tgt = -1;
        if (rp && sscanf(rp, "rpm[%d]", &rpm) == 1) {
            t->fan_rpm = rpm;
            const char *tp = strstr(line, "target[");
            if (tp && sscanf(tp, "target[%d]", &tgt) == 1 && tgt >= 0 && tgt <= 100)
                t->fan_pct = tgt;
            else
                t->fan_pct = -1;
            t->has_fan = 1;
        }
    }

    /* MicroSD card free space (fallback to internal /data/tinkerglass) */
    t->has_sd = 0;
    t->sd_is_internal = 0;
    struct statvfs v;
    if ((statvfs(SD_DCIM_PATH, &v) == 0 || statvfs(SD_ROOT_PATH, &v) == 0) && v.f_blocks > 0) {
        unsigned long long bs = v.f_frsize ? v.f_frsize : v.f_bsize;
        t->sd_free_gb = (double)((unsigned long long)v.f_bavail * bs) / (1024.0 * 1024.0 * 1024.0);
        t->has_sd = 1;
    } else if (statvfs(TG_PATH_DATA_ROOT, &v) == 0 && v.f_blocks > 0) {
        unsigned long long bs = v.f_frsize ? v.f_frsize : v.f_bsize;
        t->sd_free_gb = (double)((unsigned long long)v.f_bavail * bs) / (1024.0 * 1024.0 * 1024.0);
        t->has_sd = 1;
        t->sd_is_internal = 1;
    }
}

/* ---- Preload command + UI sound feedback ---------------------------------- */

static void send_preload_cmd(char cmd) {
    char p[256];
    snprintf(p, sizeof p, "%s/%s", TG_PATH_RAM_TMP, HG_CMD_SOCK_NAME);
    int fd = socket(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return;
    struct sockaddr_un a;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    if (snprintf(a.sun_path, sizeof a.sun_path, "%s", p) < (int)sizeof a.sun_path)
        (void)!sendto(fd, &cmd, 1, MSG_DONTWAIT, (struct sockaddr *)&a, sizeof a);
    close(fd);
}

static void play_ui_beep(char code) {
    char p[300];
    snprintf(p, sizeof p, "%s/%s", g_run_root, TG_FILE_UI_SOUND_SOCKET);
    int fd = socket(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return;
    struct sockaddr_un a;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    if (snprintf(a.sun_path, sizeof a.sun_path, "%s", p) < (int)sizeof a.sun_path)
        (void)!sendto(fd, &code, 1, MSG_DONTWAIT, (struct sockaddr *)&a, sizeof a);
    close(fd);
}

/* ---- Non-blocking Overlay Publisher (zero conflict with Analog HUD) ------- */

typedef struct {
    int lock_fd;
    tg_popup_hdr *map;
    size_t map_len;
    char ovl_path[300];
    char lock_path[300];
} overlay_pub_t;

static void overlay_init(overlay_pub_t *o) {
    memset(o, 0, sizeof *o);
    o->lock_fd = -1;
    snprintf(o->ovl_path, sizeof o->ovl_path, "%s/%s", g_run_root, TG_FILE_OVERLAY);
    snprintf(o->lock_path, sizeof o->lock_path, "%s/%s", g_run_root, TG_FILE_OVERLAY_LOCK);
}

static void overlay_release(overlay_pub_t *o) {
    if (o->lock_fd >= 0) unlink(o->ovl_path);
    if (o->map) { munmap(o->map, o->map_len); o->map = NULL; o->map_len = 0; }
    if (o->lock_fd >= 0) { close(o->lock_fd); o->lock_fd = -1; }
}

/* Acquire overlay lock non-blocking (fails cleanly if Analog HUD owns it). */
static int overlay_acquire(overlay_pub_t *o) {
    if (o->lock_fd >= 0) return 0;
    int fd = open(o->lock_path, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (fd < 0) return -1;
    if (flock(fd, LOCK_EX | LOCK_NB) < 0) {
        close(fd);
        return -1;
    }
    o->lock_fd = fd;
    return 0;
}

static int overlay_publish(overlay_pub_t *o, const uint32_t *canvas, int x, int y, int w, int h) {
    if (overlay_acquire(o) < 0) return -1;
    tg_popup_hdr *m = o->map;
    if (m && m->x == x && m->y == y && m->w == w && m->h == h)
        return tg_popup_write_card(m, canvas, TG_UI_W, 0);

    char tmp[320];
    snprintf(tmp, sizeof tmp, "%s.hg.new", o->ovl_path);
    size_t len = sizeof(tg_popup_hdr) + (size_t)w * (size_t)h * 4u;
    int fd = open(tmp, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) return -1;
    m = posix_fallocate(fd, 0, (off_t)len) == 0
        ? (tg_popup_hdr *)mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0)
        : MAP_FAILED;
    close(fd);
    if (m == MAP_FAILED) { unlink(tmp); return -1; }

    *m = (tg_popup_hdr){ .magic = TG_POPUP_MAGIC, .x = x, .y = y, .w = w, .h = h };
    tg_popup_write_card(m, canvas, TG_UI_W, 0);
    if (rename(tmp, o->ovl_path) < 0) {
        munmap(m, len);
        unlink(tmp);
        return -1;
    }
    if (o->map) munmap(o->map, o->map_len);
    o->map = m;
    o->map_len = len;
    return 1;
}

/* ---- Avionics HUD & Toast Drawing (tg_ui_open_canvas, theme-aware) -------- */

static uint32_t with_alpha(uint32_t argb, uint32_t a) {
    return (argb & 0x00ffffffu) | ((a & 0xffu) << 24);
}

static void clear_region(tg_ui *ui, int w, int h) {
    uint32_t *px = tg_ui_pixels(ui);
    for (int y = 0; y < h; y++)
        memset(px + (size_t)y * TG_UI_W, 0, (size_t)w * 4u);
}

static void fmt_mmss(char *out, size_t n, int sec) {
    if (sec < 0) sec = 0;
    snprintf(out, n, "%02d:%02d", sec / 60, sec % 60);
}

static void draw_hud(tg_ui *ui, const telemetry_t *t, const hg_detector *det,
                     const hg_config *cfg, int64_t rem_ms, int64_t total_ms) {
    tg_ui_load_palette(ui);
    clear_region(ui, HUD_W, HUD_H);

    uint32_t c_card   = with_alpha(tg_ui_color(ui, TG_PAL_CARD), 0xE2);
    uint32_t c_tile   = with_alpha(tg_ui_color(ui, TG_PAL_TILE), 0xD8);
    uint32_t c_edge   = with_alpha(tg_ui_color(ui, TG_PAL_CARD_EDGE), 0xF0);
    uint32_t c_line   = with_alpha(tg_ui_color(ui, TG_PAL_LINE), 0x60);
    uint32_t c_text   = tg_ui_color(ui, TG_PAL_TEXT);
    uint32_t c_muted  = tg_ui_color(ui, TG_PAL_MUTED);
    uint32_t c_accent = tg_ui_color(ui, TG_PAL_ACCENT);
    uint32_t c_aink   = tg_ui_color(ui, TG_PAL_ACCENT_INK);
    uint32_t c_off    = with_alpha(tg_ui_color(ui, TG_PAL_OFF), 0xC0);

    /* Main glass card */
    tg_ui_rect(ui, 0, 0, HUD_W, HUD_H, 22, c_card);
    tg_ui_outline(ui, 0, 0, HUD_W, HUD_H, 22, 2, c_edge);

    /* Countdown accent bar along top edge */
    if (total_ms > 0 && rem_ms > 0) {
        int bw = (int)((HUD_W - 44) * rem_ms / total_ms);
        if (bw < 6) bw = 6;
        if (bw > HUD_W - 44) bw = HUD_W - 44;
        tg_ui_rect(ui, 22, 2, bw, 4, 2, c_accent);
    }

    /* Header row: Status badge + Mode + Timers */
    const char *badge = t->armed ? "ARMED" : t->analog ? "ANALOG" : t->connected ? "O4 LINK" : "STANDBY";
    uint32_t badge_bg = t->armed ? TG_UI_DOT_GREEN : t->analog ? TG_UI_DOT_AMBER :
                        t->connected ? c_accent : c_off;
    uint32_t badge_fg = (t->armed || t->analog || t->connected) ? c_aink : c_text;
    int bw = tg_ui_text_width(ui, TG_FONT_SMALL, badge) + 24;
    tg_ui_rect(ui, 20, 16, bw, 32, 16, badge_bg);
    tg_ui_text(ui, TG_FONT_SMALL, 32, 19, badge, badge_fg);

    int hx = 20 + bw + 14;
    if (t->rec) {
        char rbuf[32], rtm[16];
        fmt_mmss(rtm, sizeof rtm, t->rec_s);
        snprintf(rbuf, sizeof rbuf, "REC %s", rtm);
        int rw = tg_ui_text_width(ui, TG_FONT_SMALL, rbuf) + 22;
        tg_ui_rect(ui, hx, 16, rw, 32, 16, TG_UI_DOT_RED);
        tg_ui_text(ui, TG_FONT_SMALL, hx + 11, 19, rbuf, 0xffffffffu);
        hx += rw + 12;
    }
    if (t->muted) {
        const char *ms = "MUTED";
        int mw = tg_ui_text_width(ui, TG_FONT_SMALL, ms) + 20;
        tg_ui_rect(ui, hx, 16, mw, 32, 16, TG_UI_DOT_AMBER);
        tg_ui_text(ui, TG_FONT_SMALL, hx + 10, 19, ms, 0xff090909u);
    }

    /* Right side of header: Flight timer + gesture shortcuts */
    char flt[32], fmm[16];
    fmt_mmss(fmm, sizeof fmm, t->flight_s);
    snprintf(flt, sizeof flt, "FLT %s", fmm);
    int fw = tg_ui_text_width(ui, TG_FONT_MONO, flt);
    tg_ui_text(ui, TG_FONT_MONO, HUD_W - 22 - fw, 17, flt, t->armed ? TG_UI_DOT_GREEN : c_text);

    tg_ui_rect(ui, 20, 56, HUD_W - 40, 1, 0, c_line);

    /* 4 telemetry tiles */
    const int gap = 12, pad = 20, ty = 66, th = 84;
    const int tw = (HUD_W - 2 * pad - 3 * gap) / 4;
    char v0[32], d0[32], v1[32], d1[32], v2[32], d2[32], v3[32], d3[32];
    uint32_t vc0 = c_text, vc1 = c_text, vc2 = c_text, vc3 = c_text;

    /* Cell 0: Goggles Battery */
    if (t->has_batt) {
        snprintf(v0, sizeof v0, "%d%%%s", t->batt_soc, t->batt_chg ? "+" : "");
        vc0 = t->batt_soc <= 15 ? TG_UI_DOT_RED : t->batt_soc <= 30 ? TG_UI_DOT_AMBER : TG_UI_DOT_GREEN;
        if (t->has_batt_temp) snprintf(d0, sizeof d0, "%d °C%s", t->batt_temp_c, t->batt_chg ? " CHG" : "");
        else snprintf(d0, sizeof d0, "%s", t->batt_chg ? "CHARGING" : "PACK");
    } else {
        snprintf(v0, sizeof v0, "--%%");
        snprintf(d0, sizeof d0, "NO DATA");
    }

    /* Cell 1: CPU & RF Temp */
    if (t->has_cpu_temp) {
        snprintf(v1, sizeof v1, "%d °C", t->cpu_temp_c);
        vc1 = t->cpu_temp_c >= 80 ? TG_UI_DOT_RED : t->cpu_temp_c >= 68 ? TG_UI_DOT_AMBER : c_text;
    } else snprintf(v1, sizeof v1, "-- °C");
    if (t->has_rf_temp) snprintf(d1, sizeof d1, "RF %d °C", t->rf_temp_c);
    else snprintf(d1, sizeof d1, "CPU TEMP");

    /* Cell 2: Cooling Fan */
    if (t->has_fan) {
        snprintf(v2, sizeof v2, "%d", t->fan_rpm);
        if (t->fan_pct >= 0) snprintf(d2, sizeof d2, "RPM · %d%%", t->fan_pct);
        else snprintf(d2, sizeof d2, "RPM");
    } else {
        snprintf(v2, sizeof v2, "--");
        snprintf(d2, sizeof d2, "FAN RPM");
    }

    /* Cell 3: MicroSD Free */
    if (t->has_sd) {
        snprintf(v3, sizeof v3, t->sd_free_gb >= 10.0 ? "%.0f GB" : "%.1f GB", t->sd_free_gb);
        vc3 = t->sd_free_gb < 2.0 ? TG_UI_DOT_RED : t->sd_free_gb < 5.0 ? TG_UI_DOT_AMBER : c_text;
        snprintf(d3, sizeof d3, "%s", t->sd_is_internal ? "DATA FREE" : "SD FREE");
    } else {
        snprintf(v3, sizeof v3, "--");
        snprintf(d3, sizeof d3, "NO SD");
    }

    const char *labels[4] = { "GOGGLES", "SOC / RF", "COOLING", "STORAGE" };
    const char *vals[4]   = { v0, v1, v2, v3 };
    const char *dets[4]   = { d0, d1, d2, d3 };
    const uint32_t vcs[4] = { vc0, vc1, vc2, vc3 };

    for (int i = 0; i < 4; i++) {
        int x = pad + i * (tw + gap);
        tg_ui_rect(ui, x, ty, tw, th, 14, c_tile);
        tg_ui_text(ui, TG_FONT_SMALL, x + 12, ty + 8, labels[i], c_muted);
        tg_ui_text(ui, TG_FONT_STRONG, x + 12, ty + 30, vals[i], vcs[i]);
        tg_ui_text(ui, TG_FONT_SMALL, x + 12, ty + 58, dets[i], c_muted);
    }

    /* Bottom live head attitude bar + gesture hint */
    int by = ty + th + 12;
    int bar_x = pad, bar_w = 340, bar_y = by + 16, bar_h = 8;
    tg_ui_rect(ui, bar_x, bar_y, bar_w, bar_h, 4, c_off);

    /* Center tick and ±angle_deg threshold markers */
    float span_deg = 60.0f;
    int cx = bar_x + bar_w / 2;
    tg_ui_rect(ui, cx - 1, bar_y - 5, 2, bar_h + 10, 1, c_muted);
    int th_px = (int)((float)cfg->angle_deg / span_deg * (float)(bar_w / 2));
    if (th_px > bar_w / 2 - 4) th_px = bar_w / 2 - 4;
    tg_ui_rect(ui, cx - th_px, bar_y - 3, 2, bar_h + 6, 1, c_accent);
    tg_ui_rect(ui, cx + th_px, bar_y - 3, 2, bar_h + 6, 1, c_accent);

    /* Live yaw marker */
    float cyaw = det->rel_yaw;
    if (cyaw < -span_deg) cyaw = -span_deg;
    if (cyaw > span_deg) cyaw = span_deg;
    int mx = cx + (int)(cyaw / span_deg * (float)(bar_w / 2));
    tg_ui_rect(ui, mx - 6, bar_y - 4, 12, bar_h + 8, 6, c_accent);

    /* Numeric yaw/pitch + action hints */
    char att[96];
    snprintf(att, sizeof att, "YAW %+03d°  P %+03d°  L:%s R:%s",
             (int)lrintf(det->rel_yaw), (int)lrintf(det->rel_pitch),
             hg_action_short(cfg->left_action), hg_action_short(cfg->right_action));
    tg_ui_text(ui, TG_FONT_MONO, bar_x + bar_w + 18, by + 6, att, c_muted);
}

static void draw_toast(tg_ui *ui, const char *title, const char *sub, uint32_t dot_col) {
    tg_ui_load_palette(ui);
    clear_region(ui, TOAST_W, TOAST_H);

    uint32_t c_card  = with_alpha(tg_ui_color(ui, TG_PAL_CARD), 0xE8);
    uint32_t c_edge  = with_alpha(tg_ui_color(ui, TG_PAL_CARD_EDGE), 0xF0);
    uint32_t c_text  = tg_ui_color(ui, TG_PAL_TEXT);
    uint32_t c_muted = tg_ui_color(ui, TG_PAL_MUTED);

    tg_ui_rect(ui, 0, 0, TOAST_W, TOAST_H, 20, c_card);
    tg_ui_outline(ui, 0, 0, TOAST_W, TOAST_H, 20, 2, c_edge);
    tg_ui_rect(ui, 22, (TOAST_H - 18) / 2, 18, 18, 9, dot_col);
    tg_ui_text(ui, TG_FONT_STRONG, 54, 12, title, c_text);
    if (sub && *sub) tg_ui_text(ui, TG_FONT_SMALL, 54, 44, sub, c_muted);
}

static void hud_coords(int pos, int *x, int *y) {
    switch (pos) {
    case HG_POS_BOTTOM_CENTER: *x = (TG_SCREEN_W - HUD_W) / 2; *y = TG_SCREEN_H - HUD_H - 44; break;
    case HG_POS_TOP_LEFT:      *x = 44;                        *y = 34; break;
    case HG_POS_TOP_RIGHT:     *x = TG_SCREEN_W - HUD_W - 44;  *y = 34; break;
    default:                   *x = (TG_SCREEN_W - HUD_W) / 2; *y = 34; break;
    }
}

/* ---- Status & Config Helpers ---------------------------------------------- */

static void publish_home_status(const char *tone, const char *val, const char *detail, const char *shortv) {
    static char last[TG_HOME_STATUS_MAX];
    char buf[TG_HOME_STATUS_MAX];
    if (!g_self_lines[0]) tg_status_self(g_self_lines, sizeof g_self_lines);
    int n = snprintf(buf, sizeof buf,
                     "%stone=%s\nvalue=%s\ndetail=%s\nshort=%s\npill=settings %s -\n",
                     g_self_lines, tone, val, detail, shortv, tone);
    if (n <= 0 || (size_t)n >= sizeof buf || !strcmp(buf, last)) return;
    if (tg_status_store(g_status_path, buf) == 0)
        memcpy(last, buf, (size_t)n + 1);
}

static void reload_config(hg_config *cfg, struct stat *last_st) {
    struct stat st;
    if (stat(g_cfg_file, &st) < 0) {
        if (last_st->st_ino != 0) {
            hg_config_defaults(cfg);
            memset(last_st, 0, sizeof *last_st);
        }
        return;
    }
    if (st.st_ino == last_st->st_ino && st.st_size == last_st->st_size &&
        st.st_mtim.tv_sec == last_st->st_mtim.tv_sec &&
        st.st_mtim.tv_nsec == last_st->st_mtim.tv_nsec)
        return;
    char buf[2048];
    if (tg_status_read(g_cfg_file, buf, sizeof buf) == 0) {
        hg_config_parse(buf, cfg);
        *last_st = st;
    }
}

static int parent_alive(pid_t watch_pid) {
    if (watch_pid <= 1) return 1;
    return kill(watch_pid, 0) == 0 || errno == EPERM;
}

/* ---- Main Daemon Loop ----------------------------------------------------- */

static int run_daemon(pid_t watch_pid) {
    setpriority(PRIO_PROCESS, 0, 10);
    signal(SIGPIPE, SIG_IGN);
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_sig;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);

    int lk = open(g_lock_path, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (lk < 0) return 1;
    if (flock(lk, LOCK_EX | LOCK_NB) < 0) {
        close(lk);
        return 0; /* already running */
    }

    tg_status_self(g_self_lines, sizeof g_self_lines);
    tg_status_store(g_state_path, g_self_lines);

    hg_config cfg;
    hg_config_defaults(&cfg);
    struct stat cfg_st;
    memset(&cfg_st, 0, sizeof cfg_st);
    reload_config(&cfg, &cfg_st);

    hg_detector det;
    hg_detector_reset(&det);

    tg_ui *ui = tg_ui_open_canvas("head_gestures");
    overlay_pub_t ovl;
    overlay_init(&ovl);

    telemetry_t tel;
    memset(&tel, 0, sizeof tel);

    int hub_fd = -1, hub_busy = 0, warned = 0;
    int64_t next_hub_try = 0, last_cfg = 0, last_hw = 0, last_draw = 0, last_parent = 0;

    enum { SHOW_NONE = 0, SHOW_HUD, SHOW_TOAST };
    int show_mode = SHOW_NONE;
    int64_t show_until = 0, show_total = 0;
    char toast_title[48] = "", toast_sub[64] = "";
    uint32_t toast_dot = TG_UI_DOT_BLUE;

    publish_home_status("amber", "Connecting", "Waiting for core.hub", "Wait");

    while (!g_quit) {
        int64_t t_ms = now_ms();

        /* Exit cleanly if dji_glasses restarted or died */
        if (watch_pid > 1 && t_ms - last_parent >= 1000) {
            last_parent = t_ms;
            if (!parent_alive(watch_pid)) break;
        }

        /* Live config hot-reload every 500 ms */
        if (t_ms - last_cfg >= 500) {
            last_cfg = t_ms;
            reload_config(&cfg, &cfg_st);
        }

        /* Connect/subscribe to core.hub IMU topic */
        if (hub_fd < 0 && t_ms >= next_hub_try) {
            next_hub_try = t_ms + 1500;
            tg_hub_welcome w;
            int st = 0;
            hub_fd = tg_hub_open("head_gestures", &w, &st);
            if (hub_fd >= 0 && (st = tg_hub_subscribe(hub_fd, TG_HUB_TOPIC_IMU)) != TG_HUB_OK) {
                tg_hub_close(hub_fd);
                hub_fd = -1;
            }
            if (hub_fd >= 0) {
                warned = 0;
                hub_busy = 0;
                hg_detector_reset(&det);
                tgc_log('I', "head_gestures", "subscribed to core.hub IMU (hub pid %u)", w.hub_pid);
            } else if (!warned++) {
                tgc_log('W', "head_gestures", "core.hub unavailable: %s", tg_hub_strerror(st));
            }
        }

        /* Receive 100 Hz IMU samples (or sleep 50 ms if hub offline) */
        int gest = HG_GEST_NONE;
        if (hub_fd >= 0) {
            tg_hub_msg m;
            int r = tg_hub_recv(hub_fd, &m, 50);
            if (r < 0) {
                tgc_log('W', "head_gestures", "core.hub connection lost; reconnecting");
                tg_hub_close(hub_fd);
                hub_fd = -1;
                hg_detector_reset(&det);
            } else if (r > 0) {
                if (m.hdr.type == TG_HUB_SAMPLE && m.hdr.topic == TG_HUB_TOPIC_IMU) {
                    hub_busy = 0;
                    float yaw, pitch, roll;
                    tg_hub_imu_ypr(&m.u.imu, &yaw, &pitch, &roll);
                    gest = hg_detector_update(&det, &cfg, yaw, pitch, roll, m.u.imu.t_us);
                } else if (m.hdr.type == TG_HUB_EVENT) {
                    hub_busy = (m.hdr.status == TG_HUB_E_UNAVAILABLE);
                    tgc_log('W', "head_gestures", "hub event: %s", tg_hub_strerror(m.hdr.status));
                }
            }
        } else {
            tgc_sleep_ms(50);
        }

        /* Dispatch triggered gesture */
        if (gest != HG_GEST_NONE) {
            int act = hg_action_for_gesture(&cfg, gest);
            if (act != HG_ACT_OFF) {
                read_preload_state(&tel);
                if (cfg.beep_feedback && !tel.muted) play_ui_beep('s');
                tgc_log('I', "head_gestures", "gesture %d -> action %s", gest, hg_action_name(act));

                if (act == HG_ACT_HUD) {
                    if (show_mode == SHOW_HUD) {
                        show_mode = SHOW_NONE;
                        overlay_release(&ovl);
                    } else {
                        read_hw_telemetry(&tel);
                        last_hw = t_ms;
                        show_mode = SHOW_HUD;
                        show_total = (int64_t)cfg.hud_seconds * 1000LL;
                        show_until = t_ms + show_total;
                        last_draw = 0;
                    }
                } else if (act == HG_ACT_RECORD) {
                    int prev_seq = tel.rec_seq;
                    send_preload_cmd('R');
                    int responded = 0;
                    for (int i = 0; i < 20; i++) {
                        tgc_sleep_ms(20);
                        read_preload_state(&tel);
                        if (tel.rec_seq != prev_seq) { responded = 1; break; }
                    }
                    hg_rec_feedback fb;
                    hg_format_rec_feedback(responded, tel.rec_err, tel.rec_action,
                                           toast_sub, sizeof toast_sub, &fb);
                    snprintf(toast_title, sizeof toast_title, "%s", fb.title);
                    toast_dot = !fb.ok ? TG_UI_DOT_AMBER
                              : (fb.recording ? TG_UI_DOT_RED : TG_UI_DOT_GREY);
                    show_mode = SHOW_TOAST;
                    show_until = now_ms() + TOAST_DURATION_MS;
                    last_draw = 0;
                } else if (act == HG_ACT_MUTE) {
                    send_preload_cmd('M');
                    int next_muted = !tel.muted;
                    snprintf(toast_title, sizeof toast_title, "%s",
                             next_muted ? "AUDIO MUTED" : "AUDIO ACTIVE");
                    snprintf(toast_sub, sizeof toast_sub, "%s",
                             next_muted ? "Buzzer silenced by Head Gestures" : "Buzzer notifications restored");
                    toast_dot = next_muted ? TG_UI_DOT_AMBER : TG_UI_DOT_GREEN;
                    show_mode = SHOW_TOAST;
                    show_until = t_ms + TOAST_DURATION_MS;
                    last_draw = 0;
                } else if (act == HG_ACT_REALVIEW) {
                    if (!tel.vst && (tel.armed || tel.analog)) {
                        snprintf(toast_title, sizeof toast_title, "REAL VIEW BLOCKED");
                        snprintf(toast_sub, sizeof toast_sub, "%s",
                                 tel.armed ? "Disarm aircraft first" : "Not available in Analog mode");
                        toast_dot = TG_UI_DOT_AMBER;
                    } else {
                        int prev_vseq = tel.vst_seq;
                        send_preload_cmd('V');
                        int responded = 0;
                        for (int i = 0; i < 65; i++) {
                            tgc_sleep_ms(20);
                            read_preload_state(&tel);
                            if (tel.vst_seq != prev_vseq) { responded = 1; break; }
                        }
                        if (!responded || !tel.vst_ok) {
                            snprintf(toast_title, sizeof toast_title, "REAL VIEW UNAVAILABLE");
                            snprintf(toast_sub, sizeof toast_sub, "Front cameras did not switch");
                            toast_dot = TG_UI_DOT_AMBER;
                        } else {
                            snprintf(toast_title, sizeof toast_title, "%s",
                                     tel.vst_open ? "REAL VIEW ON" : "REAL VIEW OFF");
                            snprintf(toast_sub, sizeof toast_sub, "Front cameras toggled");
                            toast_dot = TG_UI_DOT_BLUE;
                        }
                    }
                    show_mode = SHOW_TOAST;
                    show_until = now_ms() + TOAST_DURATION_MS;
                    last_draw = 0;
                } else if (act == HG_ACT_CONSOLE) {
                    if (tel.armed) {
                        snprintf(toast_title, sizeof toast_title, "CONSOLE BLOCKED");
                        snprintf(toast_sub, sizeof toast_sub, "Disarm aircraft first");
                        toast_dot = TG_UI_DOT_AMBER;
                        show_mode = SHOW_TOAST;
                        show_until = t_ms + TOAST_DURATION_MS;
                        last_draw = 0;
                    } else {
                        show_mode = SHOW_NONE;
                        overlay_release(&ovl);
                        send_preload_cmd('C');
                    }
                }
            }
        }

        /* Overlay expiration & periodic live redraw (10 Hz while HUD open) */
        if (show_mode != SHOW_NONE && t_ms >= show_until) {
            show_mode = SHOW_NONE;
            overlay_release(&ovl);
        }
        if (ui && show_mode == SHOW_HUD && t_ms - last_draw >= 100) {
            last_draw = t_ms;
            read_preload_state(&tel);
            if (t_ms - last_hw >= 1000) {
                last_hw = t_ms;
                read_hw_telemetry(&tel);
            }
            int x, y;
            hud_coords(cfg.hud_position, &x, &y);
            draw_hud(ui, &tel, &det, &cfg, show_until - t_ms, show_total);
            overlay_publish(&ovl, tg_ui_pixels(ui), x, y, HUD_W, HUD_H);
        } else if (ui && show_mode == SHOW_TOAST && last_draw == 0) {
            last_draw = t_ms;
            draw_toast(ui, toast_title, toast_sub, toast_dot);
            overlay_publish(&ovl, tg_ui_pixels(ui), (TG_SCREEN_W - TOAST_W) / 2, 34, TOAST_W, TOAST_H);
        }

        /* Update Home status only when summary state changes (zero flash spam) */
        char det_txt[80];
        snprintf(det_txt, sizeof det_txt, "%s · %d° · L:%s R:%s",
                 hg_mode_short(cfg.trigger_mode), cfg.angle_deg,
                 hg_action_short(cfg.left_action), hg_action_short(cfg.right_action));
        if (hub_fd < 0)
            publish_home_status("amber", "Waiting", "core.hub not ready", "Wait");
        else if (hub_busy)
            publish_home_status("amber", "IMU busy", "DJI Head Tracking active", "Busy");
        else if (show_mode == SHOW_HUD)
            publish_home_status("blue", "HUD Open", det_txt, "HUD");
        else
            publish_home_status("green", "Active", det_txt, hg_mode_short(cfg.trigger_mode));
    }

    overlay_release(&ovl);
    if (ui) tg_ui_close(ui);
    if (hub_fd >= 0) {
        tg_hub_unsubscribe(hub_fd, TG_HUB_TOPIC_IMU);
        tg_hub_close(hub_fd);
    }
    unlink(g_state_path);
    unlink(g_status_path);
    close(lk);
    return 0;
}

/* ---- Control Commands (start / stop / toggle) ----------------------------- */

static pid_t read_running_pid(void) {
    char buf[128];
    if (tg_status_read(g_state_path, buf, sizeof buf) < 0) return -1;
    tg_status s;
    tg_status_parse(buf, &s);
    if (s.pid > 1 && tg_status_writer_alive(&s)) return (pid_t)s.pid;
    return -1;
}

static int daemon_running(void) {
    int fd = open(g_lock_path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    int held = flock(fd, LOCK_SH | LOCK_NB) != 0;
    close(fd);
    return held;
}

static int cmd_stop(void) {
    pid_t pid = read_running_pid();
    if (pid > 1) {
        kill(pid, SIGTERM);
        for (int i = 0; i < 40 && daemon_running(); i++) tgc_sleep_ms(50);
    }
    if (!daemon_running()) {
        unlink(g_state_path);
        unlink(g_status_path);
    }
    return 0;
}

static int cmd_start(const char *self_exe, pid_t watch_pid) {
    if (daemon_running()) return 0;
    pid_t pid = fork();
    if (pid < 0) return 1;
    if (pid == 0) {
        if (fork() != 0) _exit(0);
        setsid();
        int nul = open("/dev/null", O_RDWR);
        if (nul >= 0) { dup2(nul, 0); dup2(nul, 1); dup2(nul, 2); }
        for (int fd = 3; fd < 1024; fd++) close(fd);
        char wp[32];
        snprintf(wp, sizeof wp, "%d", (int)watch_pid);
        if (watch_pid > 1) execl(self_exe, "head_gestures_daemon", "--run", "--watch-pid", wp, (char *)NULL);
        else execl(self_exe, "head_gestures_daemon", "--run", (char *)NULL);
        _exit(127);
    }
    waitpid(pid, NULL, 0);
    /* Wait briefly for state file so core.settings toggle reflects ON immediately */
    for (int i = 0; i < 20; i++) {
        if (daemon_running() && access(g_state_path, F_OK) == 0) break;
        tgc_sleep_ms(50);
    }
    return 0;
}

int main(int argc, char **argv) {
    init_paths();
    const char *cmd = argc > 1 ? argv[1] : "toggle";
    pid_t watch_pid = 0;
    for (int i = 2; i + 1 < argc; i++) {
        if (!strcmp(argv[i], "--watch-pid")) watch_pid = (pid_t)atoi(argv[i + 1]);
    }

    if (!strcmp(cmd, "--run")) return run_daemon(watch_pid);
    if (!strcmp(cmd, "stop")) return cmd_stop();
    if (!strcmp(cmd, "start")) return cmd_start(argv[0], watch_pid);
    if (!strcmp(cmd, "toggle")) {
        if (daemon_running()) return cmd_stop();
        return cmd_start(argv[0], watch_pid);
    }
    fprintf(stderr, "usage: %s [toggle|start|stop|--run] [--watch-pid PID]\n", argv[0]);
    return 2;
}
