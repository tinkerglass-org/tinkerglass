/*
 * gesture.h — pure C11 head-gesture DSP engine and config model for DJI Goggles 3.
 *
 * Consumes 100 Hz head attitude (yaw, pitch, roll in degrees from tg_hub_imu_ypr:
 * +yaw = right, +pitch = up, +roll = right ear down) and emits deliberate head
 * gesture events while rejecting normal flying head motion, gyro yaw drift,
 * ±180° wrap discontinuities, roll tilts, and diagonal movements.
 *
 * Header-only so host unit tests drive the exact same math compiled for the goggles.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef HG_GESTURE_H
#define HG_GESTURE_H

#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ---- Actions & Trigger Modes (must match mod.json options exactly) -------- */

enum hg_action {
    HG_ACT_OFF = 0,
    HG_ACT_HUD,
    HG_ACT_RECORD,
    HG_ACT_MUTE,
    HG_ACT_REALVIEW,
    HG_ACT_CONSOLE,
    HG_ACT_COUNT
};

enum hg_trigger_mode {
    HG_MODE_DOUBLE = 0,
    HG_MODE_HOLD,
    HG_MODE_SINGLE,
    HG_MODE_COUNT
};

enum hg_hud_pos {
    HG_POS_TOP_CENTER = 0,
    HG_POS_BOTTOM_CENTER,
    HG_POS_TOP_LEFT,
    HG_POS_TOP_RIGHT,
    HG_POS_COUNT
};

enum hg_gesture {
    HG_GEST_NONE = 0,
    HG_GEST_LEFT,
    HG_GEST_RIGHT,
    HG_GEST_NOD_UP,
};

#define HG_ANGLE_MIN      20
#define HG_ANGLE_MAX      55
#define HG_ANGLE_DEFAULT  35

#define HG_HUD_SEC_MIN     2
#define HG_HUD_SEC_MAX    15
#define HG_HUD_SEC_DEFAULT 5

/* Timing constants (microseconds) */
#define HG_WARMUP_US         1000000ULL  /* ignore first 1.0 s after start / stream resume */
#define HG_GAP_RESET_US       500000ULL  /* stream gap > 0.5 s re-anchors neutral baseline */
#define HG_MIN_EXCURSION_US    60000ULL  /* reject sub-60 ms spikes / glitches */
#define HG_FLICK_MAX_US       850000ULL  /* max duration of a single flick / 1st tap of double */
#define HG_DOUBLE_WINDOW_US  1500000ULL  /* max time from 1st excursion end to 2nd entry */
#define HG_HOLD_US            600000ULL  /* sustained hold duration in Hold mode */
#define HG_COOLDOWN_US       1500000ULL  /* refractory period after any trigger */

/* Geometry / rejection constants */
#define HG_HYSTERESIS_RATIO    0.45f     /* return-to-center ratio of active threshold */
#define HG_PITCH_SCALE         0.80f     /* pitch threshold = 0.80 * angle_deg (clamped 18..42°) */
#define HG_PITCH_MIN_DEG      18.0f
#define HG_PITCH_MAX_DEG      42.0f
#define HG_AXIS_RATIO          1.35f     /* dominant axis must exceed secondary by 1.35x */
#define HG_ROLL_REJECT_DEG    45.0f      /* ignore gestures while head is rolled > 45° */
#define HG_BASELINE_TAU_S      3.0f      /* adaptive neutral center time constant (seconds) */

/* RAM IPC paths shared by head_gestures.so (preload) and head_gestures_daemon */
#define HG_CMD_SOCK_NAME   "tg-head-gestures-cmd.sock"
#define HG_LIVE_STATE_NAME "tg-head-gestures-live.state"

typedef struct hg_config {
    int auto_start;
    int left_action;
    int right_action;
    int nod_action;
    int trigger_mode;
    int angle_deg;
    int hud_seconds;
    int hud_position;
    int beep_feedback;
} hg_config;

static inline void hg_config_defaults(hg_config *c) {
    c->auto_start = 1;
    c->left_action = HG_ACT_HUD;
    c->right_action = HG_ACT_RECORD;
    c->nod_action = HG_ACT_OFF;
    c->trigger_mode = HG_MODE_DOUBLE;
    c->angle_deg = HG_ANGLE_DEFAULT;
    c->hud_seconds = HG_HUD_SEC_DEFAULT;
    c->hud_position = HG_POS_TOP_CENTER;
    c->beep_feedback = 1;
}

static inline int hg_parse_action(const char *s) {
    if (!s || !*s) return HG_ACT_OFF;
    if (!strcmp(s, "Telemetry HUD")) return HG_ACT_HUD;
    if (!strcmp(s, "Toggle Record")) return HG_ACT_RECORD;
    if (!strcmp(s, "Quick Mute")) return HG_ACT_MUTE;
    if (!strcmp(s, "Real View")) return HG_ACT_REALVIEW;
    if (!strcmp(s, "Open Console")) return HG_ACT_CONSOLE;
    return HG_ACT_OFF;
}

static inline const char *hg_action_name(int act) {
    switch (act) {
    case HG_ACT_HUD:      return "Telemetry HUD";
    case HG_ACT_RECORD:   return "Toggle Record";
    case HG_ACT_MUTE:     return "Quick Mute";
    case HG_ACT_REALVIEW: return "Real View";
    case HG_ACT_CONSOLE:  return "Open Console";
    default:              return "Off";
    }
}

static inline const char *hg_action_short(int act) {
    switch (act) {
    case HG_ACT_HUD:      return "HUD";
    case HG_ACT_RECORD:   return "REC";
    case HG_ACT_MUTE:     return "MUTE";
    case HG_ACT_REALVIEW: return "VIEW";
    case HG_ACT_CONSOLE:  return "MENU";
    default:              return "OFF";
    }
}

static inline int hg_parse_mode(const char *s) {
    if (!s || !*s) return HG_MODE_DOUBLE;
    if (!strcmp(s, "Hold (0.6 s)")) return HG_MODE_HOLD;
    if (!strcmp(s, "Single flick")) return HG_MODE_SINGLE;
    return HG_MODE_DOUBLE;
}

static inline const char *hg_mode_name(int mode) {
    switch (mode) {
    case HG_MODE_HOLD:   return "Hold (0.6 s)";
    case HG_MODE_SINGLE: return "Single flick";
    default:             return "Double gesture";
    }
}

static inline const char *hg_mode_short(int mode) {
    switch (mode) {
    case HG_MODE_HOLD:   return "Hold";
    case HG_MODE_SINGLE: return "Flick";
    default:             return "Double";
    }
}

static inline int hg_parse_pos(const char *s) {
    if (!s || !*s) return HG_POS_TOP_CENTER;
    if (!strcmp(s, "Bottom center")) return HG_POS_BOTTOM_CENTER;
    if (!strcmp(s, "Top left")) return HG_POS_TOP_LEFT;
    if (!strcmp(s, "Top right")) return HG_POS_TOP_RIGHT;
    return HG_POS_TOP_CENTER;
}

static inline int hg_clamp_int(int v, int lo, int hi) {
    return v < lo ? lo : v > hi ? hi : v;
}

static inline int hg_parse_bool(const char *s, int dflt) {
    if (!s || !*s) return dflt;
    if (!strcmp(s, "0") || !strcmp(s, "false") || !strcmp(s, "off")) return 0;
    if (!strcmp(s, "1") || !strcmp(s, "true") || !strcmp(s, "on")) return 1;
    return dflt;
}

/* Parse key=value lines from head_gestures.conf into `c` (starting from defaults). */
static inline void hg_config_parse(const char *text, hg_config *c) {
    hg_config_defaults(c);
    if (!text) return;
    for (const char *l = text; *l; ) {
        const char *nl = strchr(l, '\n');
        size_t len = nl ? (size_t)(nl - l) : strlen(l);
        if (len && l[len - 1] == '\r') len--;
        const char *eq = memchr(l, '=', len);
        if (eq && eq > l) {
            size_t kn = (size_t)(eq - l), vn = len - kn - 1;
            char k[32], v[64];
            if (kn < sizeof k && vn < sizeof v) {
                memcpy(k, l, kn); k[kn] = 0;
                memcpy(v, eq + 1, vn); v[vn] = 0;
                if (!strcmp(k, "auto_start")) c->auto_start = hg_parse_bool(v, 1);
                else if (!strcmp(k, "left_action")) c->left_action = hg_parse_action(v);
                else if (!strcmp(k, "right_action")) c->right_action = hg_parse_action(v);
                else if (!strcmp(k, "nod_action")) c->nod_action = hg_parse_action(v);
                else if (!strcmp(k, "trigger_mode")) c->trigger_mode = hg_parse_mode(v);
                else if (!strcmp(k, "angle_deg")) c->angle_deg = hg_clamp_int(atoi(v), HG_ANGLE_MIN, HG_ANGLE_MAX);
                else if (!strcmp(k, "hud_seconds")) c->hud_seconds = hg_clamp_int(atoi(v), HG_HUD_SEC_MIN, HG_HUD_SEC_MAX);
                else if (!strcmp(k, "hud_position")) c->hud_position = hg_parse_pos(v);
                else if (!strcmp(k, "beep_feedback")) c->beep_feedback = hg_parse_bool(v, 1);
            }
        }
        l = nl ? nl + 1 : l + len;
    }
}

static inline int hg_action_for_gesture(const hg_config *c, int gest) {
    switch (gest) {
    case HG_GEST_LEFT:   return c->left_action;
    case HG_GEST_RIGHT:  return c->right_action;
    case HG_GEST_NOD_UP: return c->nod_action;
    default:             return HG_ACT_OFF;
    }
}

/* ---- Angle helpers -------------------------------------------------------- */

static inline float hg_wrap_deg(float d) {
    while (d > 180.0f) d -= 360.0f;
    while (d < -180.0f) d += 360.0f;
    return d;
}

static inline float hg_pitch_thresh(int angle_deg) {
    float p = (float)angle_deg * HG_PITCH_SCALE;
    if (p < HG_PITCH_MIN_DEG) p = HG_PITCH_MIN_DEG;
    if (p > HG_PITCH_MAX_DEG) p = HG_PITCH_MAX_DEG;
    return p;
}

/* ---- Gesture Detector State Machine --------------------------------------- */

typedef struct hg_detector {
    int initialized;
    uint64_t anchor_us;          /* timestamp when baseline was initialized / reset */
    uint64_t last_us;            /* previous sample timestamp */
    uint64_t cooldown_until_us;  /* no triggers allowed before this */

    float yaw_ref;               /* adaptive neutral yaw (deg, [-180, 180]) */
    float pitch_ref;             /* adaptive neutral pitch (deg) */
    float rel_yaw;               /* latest relative yaw (deg, +right / -left) */
    float rel_pitch;             /* latest relative pitch (deg, +up / -down) */
    float roll_deg;              /* latest gravity roll (deg) */

    int active_dir;              /* HG_GEST_* currently held past threshold */
    uint64_t active_since_us;    /* when active_dir was entered */
    int fired_in_excursion;      /* 1 if Hold or 2nd-tap already fired during this excursion */

    int pending_dir;             /* HG_GEST_* waiting for 2nd tap in Double mode */
    uint64_t pending_until_us;   /* expiry of Double mode window */
} hg_detector;

static inline void hg_detector_reset(hg_detector *d) {
    memset(d, 0, sizeof *d);
}

static inline void hg_detector_recenter(hg_detector *d, float yaw, float pitch, uint64_t t_us) {
    d->initialized = 1;
    d->anchor_us = t_us;
    d->last_us = t_us;
    d->yaw_ref = hg_wrap_deg(yaw);
    d->pitch_ref = pitch;
    d->rel_yaw = 0.0f;
    d->rel_pitch = 0.0f;
    d->active_dir = HG_GEST_NONE;
    d->active_since_us = 0;
    d->fired_in_excursion = 0;
    d->pending_dir = HG_GEST_NONE;
    d->pending_until_us = 0;
}

/* Classify current relative pose into an entry gesture direction, or HG_GEST_NONE. */
static inline int hg_classify_enter(float dy, float dp, float roll, float yaw_th, float pitch_th) {
    if (fabsf(roll) > HG_ROLL_REJECT_DEG) return HG_GEST_NONE;
    float ady = fabsf(dy);
    float adp = fabsf(dp);
    if (ady >= yaw_th && ady >= HG_AXIS_RATIO * adp)
        return dy > 0.0f ? HG_GEST_RIGHT : HG_GEST_LEFT;
    if (dp >= pitch_th && dp >= HG_AXIS_RATIO * ady)
        return HG_GEST_NOD_UP;
    return HG_GEST_NONE;
}

/* 1 if the head is still held outside the hysteresis return zone for `dir`. */
static inline int hg_still_in_dir(int dir, float dy, float dp, float yaw_th, float pitch_th) {
    float y_exit = yaw_th * HG_HYSTERESIS_RATIO;
    float p_exit = pitch_th * HG_HYSTERESIS_RATIO;
    switch (dir) {
    case HG_GEST_LEFT:   return dy <= -y_exit;
    case HG_GEST_RIGHT:  return dy >= y_exit;
    case HG_GEST_NOD_UP: return dp >= p_exit;
    default:             return 0;
    }
}

/* Feed one IMU sample (degrees, monotonic µs). Returns HG_GEST_* if a gesture fired, else HG_GEST_NONE. */
static inline int hg_detector_update(hg_detector *d, const hg_config *cfg,
                                     float yaw_deg, float pitch_deg, float roll_deg,
                                     uint64_t t_us) {
    if (!isfinite(yaw_deg) || !isfinite(pitch_deg) || !isfinite(roll_deg))
        return HG_GEST_NONE;

    if (!d->initialized || t_us < d->last_us || (t_us - d->last_us) > HG_GAP_RESET_US) {
        hg_detector_recenter(d, yaw_deg, pitch_deg, t_us);
        d->roll_deg = roll_deg;
        return HG_GEST_NONE;
    }

    float dt = (float)(t_us - d->last_us) * 1e-6f;
    d->last_us = t_us;
    d->roll_deg = roll_deg;

    float yaw_th = (float)hg_clamp_int(cfg->angle_deg, HG_ANGLE_MIN, HG_ANGLE_MAX);
    float pitch_th = hg_pitch_thresh((int)yaw_th);

    float dy = hg_wrap_deg(yaw_deg - d->yaw_ref);
    float dp = pitch_deg - d->pitch_ref;
    d->rel_yaw = dy;
    d->rel_pitch = dp;

    /* Expire stale double-gesture window */
    if (d->pending_dir != HG_GEST_NONE && t_us > d->pending_until_us) {
        d->pending_dir = HG_GEST_NONE;
        d->pending_until_us = 0;
    }

    /* Adaptive neutral-zone baseline tracking (frozen during active excursion or pending 2nd tap) */
    if (d->active_dir == HG_GEST_NONE && d->pending_dir == HG_GEST_NONE &&
        fabsf(dy) < yaw_th * HG_HYSTERESIS_RATIO && fabsf(dp) < pitch_th * HG_HYSTERESIS_RATIO) {
        float alpha = dt / HG_BASELINE_TAU_S;
        if (alpha > 0.25f) alpha = 0.25f;
        if (alpha > 0.0f) {
            d->yaw_ref = hg_wrap_deg(d->yaw_ref + alpha * dy);
            d->pitch_ref = d->pitch_ref + alpha * dp;
            dy = hg_wrap_deg(yaw_deg - d->yaw_ref);
            dp = pitch_deg - d->pitch_ref;
            d->rel_yaw = dy;
            d->rel_pitch = dp;
        }
    }

    /* Warmup guard after start or stream resume */
    if (t_us - d->anchor_us < HG_WARMUP_US) {
        d->active_dir = HG_GEST_NONE;
        d->pending_dir = HG_GEST_NONE;
        return HG_GEST_NONE;
    }

    int in_cooldown = (d->cooldown_until_us != 0 && t_us < d->cooldown_until_us);

    /* Currently inside an excursion */
    if (d->active_dir != HG_GEST_NONE) {
        int dir = d->active_dir;
        uint64_t held_us = t_us - d->active_since_us;

        if (hg_still_in_dir(dir, dy, dp, yaw_th, pitch_th)) {
            /* Hold mode: fires once excursion has been held >= HG_HOLD_US */
            if (!in_cooldown && !d->fired_in_excursion &&
                cfg->trigger_mode == HG_MODE_HOLD && held_us >= HG_HOLD_US) {
                d->fired_in_excursion = 1;
                d->pending_dir = HG_GEST_NONE;
                d->cooldown_until_us = t_us + HG_COOLDOWN_US;
                return dir;
            }
            /* Double mode: 2nd excursion fires as soon as it survives the 60 ms glitch filter */
            if (!in_cooldown && !d->fired_in_excursion &&
                cfg->trigger_mode == HG_MODE_DOUBLE &&
                d->pending_dir == dir && held_us >= HG_MIN_EXCURSION_US) {
                d->fired_in_excursion = 1;
                d->pending_dir = HG_GEST_NONE;
                d->pending_until_us = 0;
                d->cooldown_until_us = t_us + HG_COOLDOWN_US;
                return dir;
            }
            return HG_GEST_NONE;
        }

        /* Returned to neutral zone */
        d->active_dir = HG_GEST_NONE;
        int already_fired = d->fired_in_excursion;
        d->fired_in_excursion = 0;

        if (in_cooldown || already_fired)
            return HG_GEST_NONE;

        if (held_us >= HG_MIN_EXCURSION_US && held_us <= HG_FLICK_MAX_US) {
            if (cfg->trigger_mode == HG_MODE_SINGLE) {
                d->cooldown_until_us = t_us + HG_COOLDOWN_US;
                return dir;
            }
            if (cfg->trigger_mode == HG_MODE_DOUBLE) {
                /* Record 1st crisp flick and open the window for the 2nd */
                d->pending_dir = dir;
                d->pending_until_us = t_us + HG_DOUBLE_WINDOW_US;
            }
        } else if (cfg->trigger_mode == HG_MODE_DOUBLE && d->pending_dir == dir) {
            /* Held too long or too short: cancel pending sequence */
            d->pending_dir = HG_GEST_NONE;
            d->pending_until_us = 0;
        }
        return HG_GEST_NONE;
    }

    /* Neutral zone: check if entering a new excursion */
    int enter = hg_classify_enter(dy, dp, roll_deg, yaw_th, pitch_th);
    if (enter != HG_GEST_NONE) {
        /* If a pending double gesture was in a different direction, discard it */
        if (d->pending_dir != HG_GEST_NONE && d->pending_dir != enter) {
            d->pending_dir = HG_GEST_NONE;
            d->pending_until_us = 0;
        }
        d->active_dir = enter;
        d->active_since_us = t_us;
        d->fired_in_excursion = 0;
    }

    return HG_GEST_NONE;
}

/* ---- DVR Toggle Feedback Formatting (shared with host unit tests) -------- */

enum {
    HG_REC_ERR_NO_SERVICE = -1,
    HG_REC_ERR_STOPPING   = -2,
    HG_REC_ERR_NO_SOURCE  = -1008
};

typedef struct hg_rec_feedback {
    int ok;           /* 1 = started or stopped cleanly, 0 = refused / error */
    int recording;    /* 1 = recording started, 0 = stopped / idle */
    const char *title;
    const char *sub;
} hg_rec_feedback;

static inline void hg_format_rec_feedback(int responded, int rec_err, int rec_action,
                                          char *sub_buf, size_t sub_cap,
                                          hg_rec_feedback *out) {
    out->ok = 0;
    out->recording = 0;
    if (!responded) {
        out->title = "DVR NO RESPONSE";
        snprintf(sub_buf, sub_cap, "Preload bridge busy");
    } else if (rec_err == HG_REC_ERR_NO_SOURCE) {
        out->title = "DVR UNAVAILABLE";
        snprintf(sub_buf, sub_cap, "No active video feed or microSD");
    } else if (rec_err == HG_REC_ERR_STOPPING) {
        out->title = "DVR BUSY";
        snprintf(sub_buf, sub_cap, "Finishing previous recording...");
    } else if (rec_err == HG_REC_ERR_NO_SERVICE) {
        out->title = "DVR UNAVAILABLE";
        snprintf(sub_buf, sub_cap, "Recorder service not ready");
    } else if (rec_err != 0) {
        out->title = "DVR ERROR";
        snprintf(sub_buf, sub_cap, "DJI recorder error %d", rec_err);
    } else if (rec_action) {
        out->ok = 1;
        out->recording = 1;
        out->title = "DVR RECORDING";
        snprintf(sub_buf, sub_cap, "1080p goggles capture active");
    } else {
        out->ok = 1;
        out->recording = 0;
        out->title = "DVR STOPPED";
        snprintf(sub_buf, sub_cap, "Saved to microSD DCIM");
    }
    out->sub = sub_buf;
}

#endif /* HG_GESTURE_H */
