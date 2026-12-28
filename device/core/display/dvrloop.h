/*
 * Low-wear loop DVR cleanup for core.display's `dvr_loop` / `dvr_loop_gb` settings.
 *
 * Keeps at least `reserve_bytes` free on the SD card while recording without ever writing to the
 * card: it only scans DCIM when free space is below the reserve, removes the single oldest eligible
 * completed DJI_*.MOV/.MP4 (plus matching .SRT/.LRF/.THM sidecars), re-checks free space, and stops
 * immediately once the reserve is restored or `max_delete` videos are removed.
 *
 * Ordering uses natural case-insensitive (subdir, filename) comparison rather than mtime, because
 * the goggles' clock can jump backwards on boot. Symlinks, non-DJI files, subdirectories deeper
 * than one level, and the newest recording are never deleted.
 *
 * Header-only so a host test can drive it. SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef DVRLOOP_H
#define DVRLOOP_H

#include <dirent.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <time.h>
#include <unistd.h>

#define DVR_MAX_SUBDIR 64
#define DVR_MAX_NAME   128
#define DVR_MAX_PATH   512

typedef enum {
    DVR_OK_ENOUGH_SPACE = 0,
    DVR_OK_DELETED,
    DVR_SKIP_UNMOUNTED,
    DVR_SKIP_RDONLY,
    DVR_SKIP_NO_CANDIDATE,
    DVR_SKIP_RESERVE_TOO_LARGE,
    DVR_ERR_IO,
} dvr_loop_result;

typedef int (*dvr_statvfs_fn)(const char *path, struct statvfs *out, void *ctx);

typedef struct {
    const char *sdcard_root;
    const char *dcim_dir;
    uint64_t reserve_bytes;
    int64_t min_age_s;
    int max_delete;
    int require_mount;
    time_t now_wall;
    dvr_statvfs_fn statvfs_fn;
    void *statvfs_ctx;
} dvr_loop_cfg;

typedef struct {
    dvr_loop_result result;
    int deleted_videos;
    int deleted_sidecars;
    uint64_t freed_bytes;
    uint64_t free_before;
    uint64_t free_after;
    int total_videos;
    char last_path[DVR_MAX_PATH];
    int err;
} dvr_loop_report;

typedef struct {
    int enabled;
    int rec_known;
    int rec_active;
    int was_rec_active;
    int config_changed;
    int64_t elapsed_ms;
    int64_t poll_ms;
    int64_t fallback_ms;
    int free_dropped;
} dvr_sched_in;

static inline const char *dvr_result_name(dvr_loop_result r) {
    switch (r) {
        case DVR_OK_ENOUGH_SPACE: return "enough-space";
        case DVR_OK_DELETED: return "deleted";
        case DVR_SKIP_UNMOUNTED: return "unmounted";
        case DVR_SKIP_RDONLY: return "read-only";
        case DVR_SKIP_NO_CANDIDATE: return "no-candidate";
        case DVR_SKIP_RESERVE_TOO_LARGE: return "reserve-too-large";
        case DVR_ERR_IO: return "io-error";
    }
    return "unknown";
}

static inline int dvr_parse_bool(const char *v) {
    if (!v) return 0;
    return !strcmp(v, "1") || !strcmp(v, "true") || !strcmp(v, "on");
}

static inline int dvr_parse_gb(const char *v, int def, int min_gb, int max_gb) {
    if (!v || !*v) return def;
    char *end = NULL;
    long n = strtol(v, &end, 10);
    if (end == v || *end != '\0') return def;
    if (n < min_gb) n = min_gb;
    if (n > max_gb) n = max_gb;
    return (int)n;
}

static inline int dvr_should_check(const dvr_sched_in *in) {
    if (!in || !in->enabled) return 0;
    if (in->config_changed) return 1;
    if (in->rec_known) {
        if (in->rec_active != in->was_rec_active) return 1;
        return in->rec_active && in->elapsed_ms >= in->poll_ms;
    }
    return in->elapsed_ms >= in->fallback_ms && in->free_dropped;
}

static inline unsigned char dvr_ascii_lower(unsigned char c) {
    return (c >= 'A' && c <= 'Z') ? (unsigned char)(c + ('a' - 'A')) : c;
}

static inline int dvr_ascii_is_digit(unsigned char c) {
    return c >= '0' && c <= '9';
}

/* Case-insensitive natural comparison so DJI_9 sorts before DJI_10 and numbering beats mtime. */
static inline int dvr_natcmp(const char *a, const char *b) {
    const unsigned char *pa = (const unsigned char *)a;
    const unsigned char *pb = (const unsigned char *)b;
    while (*pa && *pb) {
        if (dvr_ascii_is_digit(*pa) && dvr_ascii_is_digit(*pb)) {
            const unsigned char *za = pa, *zb = pb;
            while (*pa == '0') pa++;
            while (*pb == '0') pb++;
            const unsigned char *na = pa, *nb = pb;
            while (dvr_ascii_is_digit(*pa)) pa++;
            while (dvr_ascii_is_digit(*pb)) pb++;
            size_t la = (size_t)(pa - na), lb = (size_t)(pb - nb);
            if (la != lb) return la < lb ? -1 : 1;
            int d = memcmp(na, nb, la);
            if (d != 0) return d < 0 ? -1 : 1;
            size_t ra = (size_t)(pa - za), rb = (size_t)(pb - zb);
            if (ra != rb) return ra < rb ? -1 : 1;
            continue;
        }
        unsigned char ca = dvr_ascii_lower(*pa), cb = dvr_ascii_lower(*pb);
        if (ca != cb) return ca < cb ? -1 : 1;
        pa++;
        pb++;
    }
    if (*pa != *pb) return *pa < *pb ? -1 : 1;
    return strcmp(a, b);
}

static inline int dvr_has_ext4(const char *s, size_t len, const char ext[4]) {
    if (len < 4) return 0;
    const unsigned char *p = (const unsigned char *)(s + len - 4);
    for (int i = 0; i < 4; i++) {
        if (dvr_ascii_lower(p[i]) != (unsigned char)ext[i]) return 0;
    }
    return 1;
}

static inline int dvr_is_video_name(const char *name) {
    size_t len = strlen(name);
    if (len < 9 || len >= DVR_MAX_NAME) return 0;
    if (dvr_ascii_lower((unsigned char)name[0]) != 'd' ||
        dvr_ascii_lower((unsigned char)name[1]) != 'j' ||
        dvr_ascii_lower((unsigned char)name[2]) != 'i' ||
        name[3] != '_') {
        return 0;
    }
    return dvr_has_ext4(name, len, ".mov") || dvr_has_ext4(name, len, ".mp4");
}

static inline int dvr_is_sidecar_of(const char *name, const char *video_name) {
    size_t vlen = strlen(video_name), nlen = strlen(name);
    if (vlen < 9 || nlen != vlen) return 0;
    size_t stem = vlen - 4;
    for (size_t i = 0; i < stem; i++) {
        if (dvr_ascii_lower((unsigned char)name[i]) != dvr_ascii_lower((unsigned char)video_name[i]))
            return 0;
    }
    return dvr_has_ext4(name, nlen, ".srt") ||
           dvr_has_ext4(name, nlen, ".lrf") ||
           dvr_has_ext4(name, nlen, ".thm");
}

static inline int dvr_entry_cmp(const char *dir_a, const char *name_a,
                                const char *dir_b, const char *name_b) {
    int c = dvr_natcmp(dir_a, dir_b);
    return c != 0 ? c : dvr_natcmp(name_a, name_b);
}

static inline int dvr_statvfs_call(const dvr_loop_cfg *cfg, struct statvfs *out) {
    if (cfg->statvfs_fn) return cfg->statvfs_fn(cfg->sdcard_root, out, cfg->statvfs_ctx);
    return statvfs(cfg->sdcard_root, out);
}

static inline int dvr_space(const struct statvfs *v, uint64_t *total_out, uint64_t *free_out) {
    if (!v || v->f_blocks == 0) return -1;
    uint64_t bsize = v->f_frsize ? (uint64_t)v->f_frsize : (uint64_t)v->f_bsize;
    if (bsize == 0) return -1;
    uint64_t blocks = (uint64_t)v->f_blocks;
    uint64_t avail = (uint64_t)v->f_bavail;
    *total_out = blocks > UINT64_MAX / bsize ? UINT64_MAX : blocks * bsize;
    *free_out = avail > UINT64_MAX / bsize ? UINT64_MAX : avail * bsize;
    return 0;
}

/* Confirm sdcard_root is a mount point distinct from its parent directory. */
static inline int dvr_is_mounted(const char *root) {
    if (!root || root[0] != '/') return 0;
    char parent[DVR_MAX_PATH];
    size_t len = strlen(root);
    if (len >= sizeof parent) return 0;
    memcpy(parent, root, len + 1);
    while (len > 1 && parent[len - 1] == '/') parent[--len] = '\0';
    char *slash = strrchr(parent, '/');
    if (!slash) return 0;
    if (slash == parent) parent[1] = '\0';
    else *slash = '\0';

    struct stat sr, sp;
    if (stat(root, &sr) != 0 || stat(parent, &sp) != 0) return 0;
    return S_ISDIR(sr.st_mode) && sr.st_dev != sp.st_dev;
}

typedef struct {
    int have_newest;
    char newest_dir[DVR_MAX_SUBDIR];
    char newest_name[DVR_MAX_NAME];
    int have_cand;
    char cand_dir[DVR_MAX_SUBDIR];
    char cand_name[DVR_MAX_NAME];
    uint64_t cand_size;
    int total_videos;
} dvr_scan_t;

static inline int dvr_join_dir(char *out, size_t cap, const char *base, const char *sub) {
    int n = sub && sub[0] ? snprintf(out, cap, "%s/%s", base, sub) : snprintf(out, cap, "%s", base);
    return n > 0 && (size_t)n < cap ? 0 : -1;
}

static inline int dvr_join_file(char *out, size_t cap, const char *base, const char *sub, const char *name) {
    int n = sub && sub[0] ? snprintf(out, cap, "%s/%s/%s", base, sub, name)
                          : snprintf(out, cap, "%s/%s", base, name);
    return n > 0 && (size_t)n < cap ? 0 : -1;
}

static inline void dvr_scan_dir(const dvr_loop_cfg *cfg, const char *sub, dvr_scan_t *sc) {
    char dir_path[DVR_MAX_PATH];
    if (dvr_join_dir(dir_path, sizeof dir_path, cfg->dcim_dir, sub) < 0) return;
    DIR *dp = opendir(dir_path);
    if (!dp) return;
    struct dirent *de;
    while ((de = readdir(dp)) != NULL) {
        const char *name = de->d_name;
        if (!name[0] || name[0] == '.') continue;
        if (!dvr_is_video_name(name)) continue;
        char full[DVR_MAX_PATH];
        if (dvr_join_file(full, sizeof full, cfg->dcim_dir, sub, name) < 0) continue;
        struct stat st;
        if (lstat(full, &st) != 0 || !S_ISREG(st.st_mode)) continue;

        sc->total_videos++;
        if (!sc->have_newest || dvr_entry_cmp(sub, name, sc->newest_dir, sc->newest_name) > 0) {
            sc->have_newest = 1;
            snprintf(sc->newest_dir, sizeof sc->newest_dir, "%s", sub);
            snprintf(sc->newest_name, sizeof sc->newest_name, "%s", name);
        }

        int too_new = cfg->min_age_s > 0 && cfg->now_wall > 0 && st.st_mtime > 0 &&
                      st.st_mtime <= cfg->now_wall &&
                      (int64_t)(cfg->now_wall - st.st_mtime) < cfg->min_age_s;
        if (too_new) continue;

        if (!sc->have_cand || dvr_entry_cmp(sub, name, sc->cand_dir, sc->cand_name) < 0) {
            sc->have_cand = 1;
            snprintf(sc->cand_dir, sizeof sc->cand_dir, "%s", sub);
            snprintf(sc->cand_name, sizeof sc->cand_name, "%s", name);
            sc->cand_size = st.st_size > 0 ? (uint64_t)st.st_size : 0;
        }
    }
    closedir(dp);
}

static inline void dvr_scan_all(const dvr_loop_cfg *cfg, dvr_scan_t *sc) {
    memset(sc, 0, sizeof *sc);
    dvr_scan_dir(cfg, "", sc);
    DIR *top = opendir(cfg->dcim_dir);
    if (!top) return;
    struct dirent *de;
    while ((de = readdir(top)) != NULL) {
        const char *sub = de->d_name;
        if (!sub[0] || sub[0] == '.' || strlen(sub) >= DVR_MAX_SUBDIR) continue;
        char full[DVR_MAX_PATH];
        if (dvr_join_dir(full, sizeof full, cfg->dcim_dir, sub) < 0) continue;
        struct stat st;
        if (lstat(full, &st) != 0 || !S_ISDIR(st.st_mode)) continue;
        dvr_scan_dir(cfg, sub, sc);
    }
    closedir(top);
}

static inline void dvr_unlink_sidecars(const dvr_loop_cfg *cfg, const char *sub,
                                       const char *video_name, dvr_loop_report *rep) {
    char dir_path[DVR_MAX_PATH];
    if (dvr_join_dir(dir_path, sizeof dir_path, cfg->dcim_dir, sub) < 0) return;
    DIR *dp = opendir(dir_path);
    if (!dp) return;
    struct dirent *de;
    while ((de = readdir(dp)) != NULL) {
        const char *name = de->d_name;
        if (!name[0] || name[0] == '.') continue;
        if (!dvr_is_sidecar_of(name, video_name)) continue;
        char full[DVR_MAX_PATH];
        if (dvr_join_file(full, sizeof full, cfg->dcim_dir, sub, name) < 0) continue;
        struct stat st;
        if (lstat(full, &st) != 0 || !S_ISREG(st.st_mode)) continue;
        uint64_t sz = st.st_size > 0 ? (uint64_t)st.st_size : 0;
        if (unlink(full) == 0) {
            rep->deleted_sidecars++;
            rep->freed_bytes += sz;
        }
    }
    closedir(dp);
}

static inline dvr_loop_report dvr_loop_run(const dvr_loop_cfg *cfg) {
    dvr_loop_report rep;
    memset(&rep, 0, sizeof rep);
    if (!cfg || !cfg->sdcard_root || !cfg->dcim_dir) {
        rep.result = DVR_ERR_IO;
        rep.err = EINVAL;
        return rep;
    }
    if (cfg->require_mount && !dvr_is_mounted(cfg->sdcard_root)) {
        rep.result = DVR_SKIP_UNMOUNTED;
        return rep;
    }

    struct statvfs v;
    if (dvr_statvfs_call(cfg, &v) != 0) {
        rep.result = DVR_ERR_IO;
        rep.err = errno;
        return rep;
    }
    if (v.f_flag & ST_RDONLY) {
        rep.result = DVR_SKIP_RDONLY;
        return rep;
    }
    uint64_t total = 0, freeb = 0;
    if (dvr_space(&v, &total, &freeb) != 0) {
        rep.result = DVR_ERR_IO;
        rep.err = EIO;
        return rep;
    }
    rep.free_before = freeb;
    rep.free_after = freeb;
    if (cfg->reserve_bytes == 0 || cfg->reserve_bytes >= total) {
        rep.result = DVR_SKIP_RESERVE_TOO_LARGE;
        return rep;
    }
    if (freeb >= cfg->reserve_bytes) {
        rep.result = DVR_OK_ENOUGH_SPACE;
        return rep;
    }

    int max_del = cfg->max_delete > 0 ? cfg->max_delete : 1;
    while (rep.deleted_videos < max_del && rep.free_after < cfg->reserve_bytes) {
        dvr_scan_t sc;
        dvr_scan_all(cfg, &sc);
        if (rep.deleted_videos == 0) rep.total_videos = sc.total_videos;
        if (sc.total_videos < 2 || !sc.have_cand || !sc.have_newest ||
            dvr_entry_cmp(sc.cand_dir, sc.cand_name, sc.newest_dir, sc.newest_name) >= 0) {
            if (rep.deleted_videos == 0) rep.result = DVR_SKIP_NO_CANDIDATE;
            break;
        }
        char full[DVR_MAX_PATH];
        if (dvr_join_file(full, sizeof full, cfg->dcim_dir, sc.cand_dir, sc.cand_name) < 0) {
            rep.result = rep.deleted_videos > 0 ? DVR_OK_DELETED : DVR_ERR_IO;
            rep.err = ENAMETOOLONG;
            break;
        }
        if (unlink(full) != 0) {
            rep.result = rep.deleted_videos > 0 ? DVR_OK_DELETED : DVR_ERR_IO;
            rep.err = errno;
            break;
        }
        rep.deleted_videos++;
        rep.freed_bytes += sc.cand_size;
        snprintf(rep.last_path, sizeof rep.last_path, "%s", full);
        dvr_unlink_sidecars(cfg, sc.cand_dir, sc.cand_name, &rep);

        if (dvr_statvfs_call(cfg, &v) != 0 || dvr_space(&v, &total, &freeb) != 0) {
            rep.err = errno ? errno : EIO;
            break;
        }
        rep.free_after = freeb;
    }
    if (rep.deleted_videos > 0) rep.result = DVR_OK_DELETED;
    return rep;
}

#endif /* DVRLOOP_H */
