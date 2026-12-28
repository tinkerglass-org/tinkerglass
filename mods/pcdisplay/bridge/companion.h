// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * companion.h — Wireless discovery (UDP :4176) + read-only DVR & Telemetry HTTP API (:4178)
 * for mobile & desktop wireless clients connecting to pcdisplay_bridge over 5 GHz Wi-Fi.
 * Started only when pcdisplay_bridge runs with -p PORT -A.
 *
 * Safety:
 *   - Read-only; never writes to /system, /vendor, or user data.
 *   - DVR downloads strictly index a freshly scanned in-memory allowlist (integer ID only;
 *     no user-supplied filesystem paths or traversal possible) and stream asynchronously
 *     on detached worker threads so UDP discovery and /api/info never stall.
 */
#ifndef TG_PCDISPLAY_COMPANION_H
#define TG_PCDISPLAY_COMPANION_H

#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <unistd.h>

#define TG_CAST_UDP_PORT       4176
#define TG_CAST_HTTP_PORT      4178
#define TG_DVR_MAX_CLIPS       64
#define TG_MAX_CONCURRENT_DL   2

#ifndef TG_COMPANION_BLACKBOX_LOG
#ifdef TG_PATH_BLACKBOX_LOG
#define TG_COMPANION_BLACKBOX_LOG TG_PATH_BLACKBOX_LOG
#else
#define TG_COMPANION_BLACKBOX_LOG "/blackbox/system/system.log"
#endif
#endif

#ifndef TG_COMPANION_SOC_MONITOR
#ifdef TG_PATH_SOC_MONITOR
#define TG_COMPANION_SOC_MONITOR TG_PATH_SOC_MONITOR
#else
#define TG_COMPANION_SOC_MONITOR "/sys/devices/platform/soc/f8100000.apb/f8046000.omc"
#endif
#endif

typedef struct {
    char path[512];
    char name[256];
    unsigned long long size;
    long long mtime;
} tg_dvr_clip_t;

typedef struct {
    int stream_port;
    int http_port;
    int udp_port;
    volatile sig_atomic_t *exit_flag;
} tg_companion_cfg_t;

typedef struct {
    int cfd;
    char path[512];
    char safe_name[256];
    volatile sig_atomic_t *exit_flag;
} tg_dl_job_t;

static pthread_mutex_t tg_clips_mu = PTHREAD_MUTEX_INITIALIZER;
static tg_dvr_clip_t tg_clips[TG_DVR_MAX_CLIPS];
static int tg_clip_count = 0;

static pthread_mutex_t tg_dl_mu = PTHREAD_MUTEX_INITIALIZER;
static int tg_dl_active = 0;

static const char *tg_root_path(char *dst, size_t cap, const char *abs_path) {
    const char *root = getenv("TG_ROOT");
    if (root && *root) {
        size_t rlen = strlen(root);
        while (rlen > 1 && root[rlen - 1] == '/') rlen--;
        snprintf(dst, cap, "%.*s%s%s", (int)rlen, root, abs_path[0] == '/' ? "" : "/", abs_path);
    } else {
        snprintf(dst, cap, "%s", abs_path);
    }
    return dst;
}

static int tg_has_video_ext(const char *name) {
    const char *dot = strrchr(name, '.');
    if (!dot) return 0;
    return !strcasecmp(dot, ".mp4") || !strcasecmp(dot, ".mov") || !strcasecmp(dot, ".m4v");
}

static int tg_cmp_clip_desc(const void *a, const void *b) {
    const tg_dvr_clip_t *ca = (const tg_dvr_clip_t *)a;
    const tg_dvr_clip_t *cb = (const tg_dvr_clip_t *)b;
    if (cb->mtime != ca->mtime) return (cb->mtime > ca->mtime) ? 1 : -1;
    return strcmp(cb->name, ca->name);
}

static int tg_clip_is_newer(long long mtime, const char *name, const tg_dvr_clip_t *other) {
    if (mtime != other->mtime) return mtime > other->mtime;
    return strcmp(name, other->name) > 0;
}

static void tg_record_clip(const char *full, const char *name, unsigned long long size, long long mtime) {
    for (int i = 0; i < tg_clip_count; i++) {
        if (!strcmp(tg_clips[i].name, name) && tg_clips[i].size == size) return;
    }
    int slot = -1;
    if (tg_clip_count < TG_DVR_MAX_CLIPS) {
        slot = tg_clip_count++;
    } else {
        int oldest = 0;
        for (int i = 1; i < tg_clip_count; i++) {
            if (tg_clip_is_newer(tg_clips[oldest].mtime, tg_clips[oldest].name, &tg_clips[i])) {
                oldest = i;
            }
        }
        if (tg_clip_is_newer(mtime, name, &tg_clips[oldest])) slot = oldest;
    }
    if (slot < 0) return;
    tg_dvr_clip_t *c = &tg_clips[slot];
    snprintf(c->path, sizeof c->path, "%s", full);
    snprintf(c->name, sizeof c->name, "%s", name);
    c->size = size;
    c->mtime = mtime;
}

static void tg_scan_dir_depth(const char *dir, int recurse_subdirs) {
    DIR *d = opendir(dir);
    if (!d) return;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (de->d_name[0] == '.') continue;
        char full[512];
        int n = snprintf(full, sizeof full, "%s/%s", dir, de->d_name);
        if (n <= 0 || (size_t)n >= sizeof full) continue;
        struct stat st;
        if (stat(full, &st) != 0) continue;
        if (S_ISDIR(st.st_mode)) {
            if (recurse_subdirs > 0) tg_scan_dir_depth(full, recurse_subdirs - 1);
            continue;
        }
        if (!S_ISREG(st.st_mode) || st.st_size <= 0) continue;
        if (!tg_has_video_ext(de->d_name)) continue;
        tg_record_clip(full, de->d_name, (unsigned long long)st.st_size, (long long)st.st_mtime);
    }
    closedir(d);
}

/* Caller must hold tg_clips_mu. */
static void tg_scan_dvr_locked(void) {
    tg_clip_count = 0;
    const char *override = getenv("TG_DVR_DIR");
    if (!override || !*override) override = getenv("G3_DVR_DIR");
    if (override && *override) {
        tg_scan_dir_depth(override, 2);
    } else {
        char p[512];
        DIR *mr = opendir(tg_root_path(p, sizeof p, "/mnt/media_rw"));
        if (mr) {
            struct dirent *de;
            while ((de = readdir(mr)) != NULL) {
                if (de->d_name[0] == '.') continue;
                char sub[512];
                int n = snprintf(sub, sizeof sub, "%s/%s/DCIM", p, de->d_name);
                if (n > 0 && (size_t)n < sizeof sub) tg_scan_dir_depth(sub, 1);
                n = snprintf(sub, sizeof sub, "%s/%s/Movies", p, de->d_name);
                if (n > 0 && (size_t)n < sizeof sub) tg_scan_dir_depth(sub, 1);
            }
            closedir(mr);
        }
        static const char *const dirs[] = {
            "/storage/sdcard0/DCIM",
            "/storage/sdcard0/Movies",
            "/sdcard/DCIM",
            "/sdcard/Movies",
        };
        for (size_t i = 0; i < sizeof(dirs) / sizeof(dirs[0]); i++) {
            tg_scan_dir_depth(tg_root_path(p, sizeof p, dirs[i]), 1);
        }
    }
    if (tg_clip_count > 1)
        qsort(tg_clips, (size_t)tg_clip_count, sizeof tg_clips[0], tg_cmp_clip_desc);
}

static int tg_read_int_file(const char *path, int fallback) {
    FILE *f = fopen(path, "r");
    if (!f) return fallback;
    int v = fallback;
    if (fscanf(f, "%d", &v) != 1) v = fallback;
    fclose(f);
    return v;
}

static int tg_cmp_int(const void *a, const void *b) {
    int x = *(const int *)a, y = *(const int *)b;
    return (x > y) - (x < y);
}

/* Reads Goggles 3 real battery SoC from /blackbox/system/system.log ("real_soc:NN"),
 * falling back to power_supply sysfs when absent. */
static int tg_read_g3_battery(void) {
    char p[512];
    FILE *f = fopen(tg_root_path(p, sizeof p, TG_COMPANION_BLACKBOX_LOG), "rb");
    if (f) {
        int found = -1;
        long size = (fseek(f, 0, SEEK_END) == 0) ? ftell(f) : 0;
        for (long want = 64L << 10; size > 0 && found < 0 && want <= (1L << 20); want *= 4) {
            long take = size > want ? want : size;
            char *buf = (char *)malloc((size_t)take + 1);
            if (!buf || fseek(f, size - take, SEEK_SET) != 0) { free(buf); break; }
            size_t got = fread(buf, 1, (size_t)take, f);
            for (size_t i = 0; i < got; i++) if (!buf[i]) buf[i] = ' ';
            buf[got] = '\0';
            char *last = NULL;
            for (char *q = strstr(buf, "real_soc:"); q; q = strstr(q + 1, "real_soc:")) {
                if (!strchr(q, '\n')) break;
                last = q;
            }
            if (last) {
                int soc = -1;
                if (sscanf(last, "real_soc:%d", &soc) == 1 && soc >= 0 && soc <= 100) found = soc;
            }
            free(buf);
            if (take == size) break;
        }
        fclose(f);
        if (found >= 0) return found;
    }
    return tg_read_int_file(tg_root_path(p, sizeof p, "/sys/class/power_supply/battery/capacity"), -1);
}

/* Reads Goggles 3 on-chip SoC thermal monitor median (temp0..temp7 in millidegrees),
 * falling back to thermal_zone0 when absent. */
static int tg_read_g3_cpu_c(void) {
    char base[512], p[560];
    tg_root_path(base, sizeof base, TG_COMPANION_SOC_MONITOR);
    snprintf(p, sizeof p, "%s/start", base);
    if (tg_read_int_file(p, 0) != 0) {
        int temps[8], n = 0;
        for (; n < 8; n++) {
            snprintf(p, sizeof p, "%s/temp%d", base, n);
            int raw = tg_read_int_file(p, -999999);
            if (raw == -999999) break;
            temps[n] = raw;
        }
        if (n > 0) {
            qsort(temps, (size_t)n, sizeof temps[0], tg_cmp_int);
            int med = (n % 2) ? temps[n / 2] : (temps[n / 2 - 1] + temps[n / 2]) / 2;
            return med > 1000 ? (med + 500) / 1000 : med;
        }
    }
    int raw = tg_read_int_file(tg_root_path(p, sizeof p, "/sys/class/thermal/thermal_zone0/temp"), -1);
    return raw > 1000 ? (raw + 500) / 1000 : raw;
}

static void tg_read_sd_stats(unsigned long long *free_mb, unsigned long long *total_mb) {
    *free_mb = 0;
    *total_mb = 0;
    struct statvfs sv;
    const char *env_sd = getenv("TG_DVR_DIR");
    if (!env_sd || !*env_sd) env_sd = getenv("G3_DVR_DIR");
    if (env_sd && *env_sd && statvfs(env_sd, &sv) == 0 && sv.f_blocks > 0) {
        unsigned long long bs = sv.f_frsize ? (unsigned long long)sv.f_frsize : (unsigned long long)sv.f_bsize;
        *free_mb = ((unsigned long long)sv.f_bavail * bs) / (1024ull * 1024ull);
        *total_mb = ((unsigned long long)sv.f_blocks * bs) / (1024ull * 1024ull);
        return;
    }
    static const char *const roots[] = {
        "/mnt/media_rw/sdcard0/DCIM",
        "/mnt/media_rw/sdcard0",
        "/storage/sdcard0",
        "/sdcard",
    };
    char p[512];
    for (size_t i = 0; i < sizeof(roots) / sizeof(roots[0]); i++) {
        if (statvfs(tg_root_path(p, sizeof p, roots[i]), &sv) == 0 && sv.f_blocks > 0) {
            unsigned long long bs = sv.f_frsize ? (unsigned long long)sv.f_frsize : (unsigned long long)sv.f_bsize;
            *free_mb = ((unsigned long long)sv.f_bavail * bs) / (1024ull * 1024ull);
            *total_mb = ((unsigned long long)sv.f_blocks * bs) / (1024ull * 1024ull);
            return;
        }
    }
}

static int tg_send_all(int fd, const void *buf, size_t len) {
    const uint8_t *p = (const uint8_t *)buf;
    while (len) {
        ssize_t w = send(fd, p, len, MSG_NOSIGNAL);
        if (w < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (w == 0) return -1;
        p += w;
        len -= (size_t)w;
    }
    return 0;
}

static void tg_send_json(int fd, const char *status, const char *json) {
    char hdr[320];
    size_t jlen = strlen(json);
    int n = snprintf(hdr, sizeof hdr,
        "HTTP/1.1 %s\r\n"
        "Content-Type: application/json\r\n"
        "Content-Length: %zu\r\n"
        "Access-Control-Allow-Origin: *\r\n"
        "Connection: close\r\n\r\n",
        status, jlen);
    if (n > 0 && tg_send_all(fd, hdr, (size_t)n) == 0) {
        (void)tg_send_all(fd, json, jlen);
    }
}

static void tg_json_escape(char *dst, size_t cap, const char *src) {
    size_t o = 0;
    for (; *src && o + 2 < cap; src++) {
        unsigned char c = (unsigned char)*src;
        if (c == '"' || c == '\\') { dst[o++] = '\\'; dst[o++] = (char)c; }
        else if (c >= 0x20) dst[o++] = (char)c;
    }
    dst[o] = '\0';
}

static void tg_safe_filename(char *dst, size_t cap, const char *src, int fallback_id) {
    size_t o = 0;
    for (; src && *src && o + 1 < cap && o < 128; src++) {
        unsigned char c = (unsigned char)*src;
        if (isalnum(c) || c == '.' || c == '_' || c == '-') {
            if (o == 0 && c == '.') continue;
            dst[o++] = (char)c;
        }
    }
    dst[o] = '\0';
    if (o == 0) snprintf(dst, cap, "DVR_%d.mp4", fallback_id);
}

static void *tg_dvr_download_thread(void *arg) {
    tg_dl_job_t *job = (tg_dl_job_t *)arg;
    struct timeval tv = { .tv_sec = 30, .tv_usec = 0 };
    setsockopt(job->cfd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);

    int ffd = open(job->path, O_RDONLY | O_CLOEXEC);
    if (ffd < 0) {
        tg_send_json(job->cfd, "404 Not Found", "{\"error\":\"cannot open clip\"}");
        goto done;
    }
    struct stat st;
    if (fstat(ffd, &st) != 0) {
        close(ffd);
        tg_send_json(job->cfd, "500 Internal Server Error", "{\"error\":\"stat failed\"}");
        goto done;
    }
    {
        const char *dot = strrchr(job->safe_name, '.');
        const char *mime = (dot && !strcasecmp(dot, ".mov")) ? "video/quicktime" : "video/mp4";
        char hdr[768];
        int hn = snprintf(hdr, sizeof hdr,
            "HTTP/1.1 200 OK\r\n"
            "Content-Type: %s\r\n"
            "Content-Length: %llu\r\n"
            "Content-Disposition: attachment; filename=\"%s\"\r\n"
            "Access-Control-Allow-Origin: *\r\n"
            "Connection: close\r\n\r\n",
            mime, (unsigned long long)st.st_size, job->safe_name);
        if (hn <= 0 || tg_send_all(job->cfd, hdr, (size_t)hn) != 0) {
            close(ffd);
            goto done;
        }
    }

    uint8_t chunk[65536];
    ssize_t n;
    while ((n = read(ffd, chunk, sizeof chunk)) > 0) {
        if (*job->exit_flag) break;
        if (tg_send_all(job->cfd, chunk, (size_t)n) != 0) break;
    }
    close(ffd);

done:
    close(job->cfd);
    free(job);
    pthread_mutex_lock(&tg_dl_mu);
    if (tg_dl_active > 0) tg_dl_active--;
    pthread_mutex_unlock(&tg_dl_mu);
    return NULL;
}

/* Returns 1 if socket fd ownership was handed off to an async download thread (do not close). */
static int tg_handle_http(int fd, const tg_companion_cfg_t *cfg) {
    struct timeval tv = { .tv_sec = 5, .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);

    char req[1024];
    ssize_t r = recv(fd, req, sizeof req - 1, 0);
    if (r <= 0) return 0;
    req[r] = '\0';

    char method[16] = {0}, path[256] = {0};
    if (sscanf(req, "%15s %255s", method, path) != 2) {
        tg_send_json(fd, "400 Bad Request", "{\"error\":\"bad request\"}");
        return 0;
    }
    if (strcmp(method, "GET") != 0) {
        tg_send_json(fd, "405 Method Not Allowed", "{\"error\":\"GET only\"}");
        return 0;
    }

    if (!strcmp(path, "/api/info")) {
        int batt = tg_read_g3_battery();
        int cpu_c = tg_read_g3_cpu_c();
        unsigned long long free_mb = 0, total_mb = 0;
        tg_read_sd_stats(&free_mb, &total_mb);
        char json[512];
        snprintf(json, sizeof json,
            "{\"model\":\"DJI Goggles 3\",\"stream_port\":%d,"
            "\"http_port\":%d,\"battery\":%d,\"cpu_c\":%d,\"sd_free_mb\":%llu,\"sd_total_mb\":%llu}",
            cfg->stream_port, cfg->http_port, batt, cpu_c, free_mb, total_mb);
        tg_send_json(fd, "200 OK", json);
        return 0;
    }

    if (!strcmp(path, "/api/dvr")) {
        size_t cap = 24576;
        char *buf = (char *)malloc(cap);
        if (!buf) { tg_send_json(fd, "500 Internal Server Error", "{\"error\":\"oom\"}"); return 0; }
        pthread_mutex_lock(&tg_clips_mu);
        tg_scan_dvr_locked();
        size_t off = (size_t)snprintf(buf, cap, "{\"clips\":[");
        for (int i = 0; i < tg_clip_count && off + 640 < cap; i++) {
            char esc[512];
            tg_json_escape(esc, sizeof esc, tg_clips[i].name);
            off += (size_t)snprintf(buf + off, cap - off,
                "%s{\"id\":%d,\"name\":\"%s\",\"size\":%llu,\"mtime\":%lld}",
                i ? "," : "", i, esc, tg_clips[i].size, tg_clips[i].mtime);
        }
        pthread_mutex_unlock(&tg_clips_mu);
        snprintf(buf + off, cap - off, "]}");
        tg_send_json(fd, "200 OK", buf);
        free(buf);
        return 0;
    }

    if (!strncmp(path, "/api/dvr/", 9)) {
        const char *id_str = path + 9;
        if (!isdigit((unsigned char)id_str[0])) {
            tg_send_json(fd, "400 Bad Request", "{\"error\":\"bad clip id\"}");
            return 0;
        }
        char *endp = NULL;
        long lid = strtol(id_str, &endp, 10);
        if (!endp || *endp != '\0' || lid < 0 || lid > 1000000) {
            tg_send_json(fd, "400 Bad Request", "{\"error\":\"bad clip id\"}");
            return 0;
        }
        int id = (int)lid;
        char clip_path[512] = {0}, clip_name[256] = {0};
        pthread_mutex_lock(&tg_clips_mu);
        if (tg_clip_count == 0) tg_scan_dvr_locked();
        int ok = (id >= 0 && id < tg_clip_count);
        if (ok) {
            snprintf(clip_path, sizeof clip_path, "%s", tg_clips[id].path);
            snprintf(clip_name, sizeof clip_name, "%s", tg_clips[id].name);
        }
        pthread_mutex_unlock(&tg_clips_mu);
        if (!ok) {
            tg_send_json(fd, "404 Not Found", "{\"error\":\"clip not found\"}");
            return 0;
        }

        pthread_mutex_lock(&tg_dl_mu);
        if (tg_dl_active >= TG_MAX_CONCURRENT_DL) {
            pthread_mutex_unlock(&tg_dl_mu);
            tg_send_json(fd, "503 Service Unavailable", "{\"error\":\"too many concurrent downloads\"}");
            return 0;
        }
        tg_dl_active++;
        pthread_mutex_unlock(&tg_dl_mu);

        tg_dl_job_t *job = (tg_dl_job_t *)calloc(1, sizeof *job);
        if (!job) {
            pthread_mutex_lock(&tg_dl_mu);
            tg_dl_active--;
            pthread_mutex_unlock(&tg_dl_mu);
            tg_send_json(fd, "500 Internal Server Error", "{\"error\":\"oom\"}");
            return 0;
        }
        job->cfd = fd;
        snprintf(job->path, sizeof job->path, "%s", clip_path);
        tg_safe_filename(job->safe_name, sizeof job->safe_name, clip_name, id);
        job->exit_flag = cfg->exit_flag;

        pthread_t th;
        if (pthread_create(&th, NULL, tg_dvr_download_thread, job) == 0) {
            pthread_detach(th);
            return 1;
        }
        free(job);
        pthread_mutex_lock(&tg_dl_mu);
        tg_dl_active--;
        pthread_mutex_unlock(&tg_dl_mu);
        tg_send_json(fd, "500 Internal Server Error", "{\"error\":\"download worker unavailable\"}");
        return 0;
    }

    tg_send_json(fd, "404 Not Found", "{\"error\":\"not found\"}");
    return 0;
}

static void *tg_companion_thread(void *arg) {
    tg_companion_cfg_t cfg = *(tg_companion_cfg_t *)arg;
    free(arg);

    int ufd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (ufd >= 0) {
        int one = 1;
        setsockopt(ufd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
        struct sockaddr_in ua = { .sin_family = AF_INET, .sin_port = htons((uint16_t)cfg.udp_port) };
        ua.sin_addr.s_addr = htonl(INADDR_ANY);
        if (bind(ufd, (struct sockaddr *)&ua, sizeof ua) < 0) { close(ufd); ufd = -1; }
    }

    int hfd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (hfd >= 0) {
        int one = 1;
        setsockopt(hfd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
        struct sockaddr_in ha = { .sin_family = AF_INET, .sin_port = htons((uint16_t)cfg.http_port) };
        ha.sin_addr.s_addr = htonl(INADDR_ANY);
        if (bind(hfd, (struct sockaddr *)&ha, sizeof ha) < 0 || listen(hfd, 8) < 0) {
            close(hfd); hfd = -1;
        }
    }

    while (!*cfg.exit_flag && (ufd >= 0 || hfd >= 0)) {
        struct pollfd pfds[2];
        nfds_t n = 0;
        int ui = -1, hi = -1;
        if (ufd >= 0) { ui = (int)n; pfds[n++] = (struct pollfd){ .fd = ufd, .events = POLLIN }; }
        if (hfd >= 0) { hi = (int)n; pfds[n++] = (struct pollfd){ .fd = hfd, .events = POLLIN }; }
        int rc = poll(pfds, n, 400);
        if (rc <= 0) continue;

        if (ui >= 0 && (pfds[ui].revents & POLLIN)) {
            char buf[32];
            struct sockaddr_in from;
            socklen_t flen = sizeof from;
            ssize_t r = recvfrom(ufd, buf, sizeof buf - 1, MSG_DONTWAIT, (struct sockaddr *)&from, &flen);
            if (r >= 7 && (!memcmp(buf, "TGCAST?", 7) || !memcmp(buf, "G3CAST?", 7))) {
                const char *tag = !memcmp(buf, "TGCAST?", 7) ? "TGCAST!" : "G3CAST!";
                char resp[96];
                int rn = snprintf(resp, sizeof resp, "%s %d %d Goggles3\n",
                                  tag, cfg.stream_port, cfg.http_port);
                if (rn > 0) (void)sendto(ufd, resp, (size_t)rn, MSG_DONTWAIT,
                                         (struct sockaddr *)&from, flen);
            }
        }
        if (hi >= 0 && (pfds[hi].revents & POLLIN)) {
            int cfd = accept(hfd, NULL, NULL);
            if (cfd >= 0) {
                if (!tg_handle_http(cfd, &cfg)) close(cfd);
            }
        }
    }

    if (ufd >= 0) close(ufd);
    if (hfd >= 0) close(hfd);
    return NULL;
}

static void tg_companion_start_ports(int stream_port, int udp_port, int http_port, volatile sig_atomic_t *exit_flag) {
    tg_companion_cfg_t *cfg = (tg_companion_cfg_t *)malloc(sizeof *cfg);
    if (!cfg) return;
    cfg->stream_port = stream_port;
    cfg->http_port = http_port;
    cfg->udp_port = udp_port;
    cfg->exit_flag = exit_flag;
    pthread_t th;
    if (pthread_create(&th, NULL, tg_companion_thread, cfg) == 0) pthread_detach(th);
    else free(cfg);
}

static inline void tg_companion_start(int stream_port, volatile sig_atomic_t *exit_flag) {
    tg_companion_start_ports(stream_port, TG_CAST_UDP_PORT, TG_CAST_HTTP_PORT, exit_flag);
}

#endif
