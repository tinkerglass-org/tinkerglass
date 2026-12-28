// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * companion.h — Wireless discovery (UDP :4176) + read-only DVR & Telemetry HTTP API (:4178)
 * for mobile & desktop wireless clients connecting to pcdisplay_bridge over 5 GHz Wi-Fi.
 * Started only when pcdisplay_bridge runs with -p PORT -A.
 *
 * Safety:
 *   - Read-only; never writes to /system, /vendor, or user data.
 *   - DVR downloads strictly index a freshly scanned in-memory allowlist (integer ID only;
 *     no user-supplied filesystem paths or traversal possible).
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
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <unistd.h>

#define TG_CAST_UDP_PORT  4176
#define TG_CAST_HTTP_PORT 4178
#define TG_DVR_MAX_CLIPS  64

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

static tg_dvr_clip_t tg_clips[TG_DVR_MAX_CLIPS];
static int tg_clip_count = 0;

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

static void tg_scan_dir(const char *dir) {
    DIR *d = opendir(dir);
    if (!d) return;
    struct dirent *de;
    while ((de = readdir(d)) != NULL && tg_clip_count < TG_DVR_MAX_CLIPS) {
        if (de->d_name[0] == '.') continue;
        if (!tg_has_video_ext(de->d_name)) continue;
        char full[512];
        int n = snprintf(full, sizeof full, "%s/%s", dir, de->d_name);
        if (n <= 0 || (size_t)n >= sizeof full) continue;
        struct stat st;
        if (stat(full, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0) continue;
        int dup = 0;
        for (int i = 0; i < tg_clip_count; i++) {
            if (!strcmp(tg_clips[i].name, de->d_name) &&
                tg_clips[i].size == (unsigned long long)st.st_size) { dup = 1; break; }
        }
        if (dup) continue;
        tg_dvr_clip_t *c = &tg_clips[tg_clip_count++];
        snprintf(c->path, sizeof c->path, "%s", full);
        snprintf(c->name, sizeof c->name, "%s", de->d_name);
        c->size = (unsigned long long)st.st_size;
        c->mtime = (long long)st.st_mtime;
    }
    closedir(d);
}

static void tg_scan_dvr(void) {
    tg_clip_count = 0;
    const char *override = getenv("TG_DVR_DIR");
    if (!override || !*override) override = getenv("G3_DVR_DIR");
    if (override && *override) {
        tg_scan_dir(override);
    } else {
        static const char *const dirs[] = {
            "/storage/sdcard0/DCIM/100MEDIA",
            "/storage/sdcard0/DCIM",
            "/storage/sdcard0/Movies",
            "/sdcard/DCIM/100MEDIA",
            "/sdcard/DCIM",
            "/sdcard/Movies",
        };
        for (size_t i = 0; i < sizeof(dirs) / sizeof(dirs[0]); i++) tg_scan_dir(dirs[i]);
        DIR *mr = opendir("/mnt/media_rw");
        if (mr) {
            struct dirent *de;
            while ((de = readdir(mr)) != NULL && tg_clip_count < TG_DVR_MAX_CLIPS) {
                if (de->d_name[0] == '.') continue;
                char p[320];
                snprintf(p, sizeof p, "/mnt/media_rw/%s/DCIM/100MEDIA", de->d_name);
                tg_scan_dir(p);
                snprintf(p, sizeof p, "/mnt/media_rw/%s/DCIM", de->d_name);
                tg_scan_dir(p);
            }
            closedir(mr);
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

static void tg_send_all(int fd, const void *buf, size_t len) {
    const uint8_t *p = (const uint8_t *)buf;
    while (len) {
        ssize_t w = send(fd, p, len, MSG_NOSIGNAL);
        if (w < 0) { if (errno == EINTR) continue; return; }
        if (w == 0) return;
        p += w;
        len -= (size_t)w;
    }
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
    if (n > 0) tg_send_all(fd, hdr, (size_t)n);
    tg_send_all(fd, json, jlen);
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

static void tg_handle_http(int fd, const tg_companion_cfg_t *cfg) {
    struct timeval tv = { .tv_sec = 5, .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);

    char req[1024];
    ssize_t r = recv(fd, req, sizeof req - 1, 0);
    if (r <= 0) return;
    req[r] = '\0';

    char method[16] = {0}, path[256] = {0};
    if (sscanf(req, "%15s %255s", method, path) != 2) {
        tg_send_json(fd, "400 Bad Request", "{\"error\":\"bad request\"}");
        return;
    }
    if (strcmp(method, "GET") != 0) {
        tg_send_json(fd, "405 Method Not Allowed", "{\"error\":\"GET only\"}");
        return;
    }

    if (!strcmp(path, "/api/info")) {
        int batt = tg_read_int_file("/sys/class/power_supply/battery/capacity", -1);
        int cpu_m = tg_read_int_file("/sys/class/thermal/thermal_zone0/temp", -1);
        int cpu_c = cpu_m > 1000 ? (cpu_m + 500) / 1000 : cpu_m;
        unsigned long long free_mb = 0, total_mb = 0;
        struct statvfs sv;
        const char *sd = getenv("TG_DVR_DIR");
        if (!sd || !*sd) sd = getenv("G3_DVR_DIR");
        if (!sd || !*sd) sd = "/storage/sdcard0";
        if (statvfs(sd, &sv) == 0 || statvfs("/sdcard", &sv) == 0) {
            free_mb = ((unsigned long long)sv.f_bavail * sv.f_frsize) / (1024ull * 1024ull);
            total_mb = ((unsigned long long)sv.f_blocks * sv.f_frsize) / (1024ull * 1024ull);
        }
        char json[512];
        snprintf(json, sizeof json,
            "{\"model\":\"DJI Goggles 3\",\"suite\":\"tinkerglass\",\"stream_port\":%d,"
            "\"http_port\":%d,\"battery\":%d,\"cpu_c\":%d,\"sd_free_mb\":%llu,\"sd_total_mb\":%llu}",
            cfg->stream_port, cfg->http_port, batt, cpu_c, free_mb, total_mb);
        tg_send_json(fd, "200 OK", json);
        return;
    }

    if (!strcmp(path, "/api/dvr")) {
        tg_scan_dvr();
        size_t cap = 16384;
        char *buf = (char *)malloc(cap);
        if (!buf) { tg_send_json(fd, "500 Internal Server Error", "{\"error\":\"oom\"}"); return; }
        size_t off = (size_t)snprintf(buf, cap, "{\"clips\":[");
        for (int i = 0; i < tg_clip_count && off + 640 < cap; i++) {
            char esc[512];
            tg_json_escape(esc, sizeof esc, tg_clips[i].name);
            off += (size_t)snprintf(buf + off, cap - off,
                "%s{\"id\":%d,\"name\":\"%s\",\"size\":%llu,\"mtime\":%lld}",
                i ? "," : "", i, esc, tg_clips[i].size, tg_clips[i].mtime);
        }
        snprintf(buf + off, cap - off, "]}");
        tg_send_json(fd, "200 OK", buf);
        free(buf);
        return;
    }

    if (!strncmp(path, "/api/dvr/", 9)) {
        const char *id_str = path + 9;
        if (!isdigit((unsigned char)id_str[0])) {
            tg_send_json(fd, "400 Bad Request", "{\"error\":\"bad clip id\"}");
            return;
        }
        char *end = NULL;
        long parsed = strtol(id_str, &end, 10);
        if (!end || *end != '\0' || parsed < 0 || parsed >= TG_DVR_MAX_CLIPS) {
            tg_send_json(fd, "400 Bad Request", "{\"error\":\"bad clip id\"}");
            return;
        }
        int id = (int)parsed;
        if (tg_clip_count == 0) tg_scan_dvr();
        if (id < 0 || id >= tg_clip_count) {
            tg_send_json(fd, "404 Not Found", "{\"error\":\"clip not found\"}");
            return;
        }
        int ffd = open(tg_clips[id].path, O_RDONLY | O_CLOEXEC);
        if (ffd < 0) {
            tg_send_json(fd, "404 Not Found", "{\"error\":\"cannot open clip\"}");
            return;
        }
        struct stat st;
        if (fstat(ffd, &st) != 0) { close(ffd); return; }
        char hdr[768];
        int hn = snprintf(hdr, sizeof hdr,
            "HTTP/1.1 200 OK\r\n"
            "Content-Type: video/mp4\r\n"
            "Content-Length: %llu\r\n"
            "Content-Disposition: attachment; filename=\"%s\"\r\n"
            "Access-Control-Allow-Origin: *\r\n"
            "Connection: close\r\n\r\n",
            (unsigned long long)st.st_size, tg_clips[id].name);
        if (hn > 0) tg_send_all(fd, hdr, (size_t)hn);

        uint8_t chunk[65536];
        ssize_t n;
        while ((n = read(ffd, chunk, sizeof chunk)) > 0) {
            if (*cfg->exit_flag) break;
            tg_send_all(fd, chunk, (size_t)n);
        }
        close(ffd);
        return;
    }

    tg_send_json(fd, "404 Not Found", "{\"error\":\"not found\"}");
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
        if (bind(hfd, (struct sockaddr *)&ha, sizeof ha) < 0 || listen(hfd, 4) < 0) {
            close(hfd); hfd = -1;
        }
    }

    while (!*cfg.exit_flag && (ufd >= 0 || hfd >= 0)) {
        struct pollfd pfds[2];
        nfds_t n = 0;
        int ui = -1, hi = -1;
        if (ufd >= 0) { ui = (int)n; pfds[n++] = (struct pollfd){ .fd = ufd, .events = POLLIN }; }
        if (hfd >= 0) { hi = (int)n; pfds[n++] = (struct pollfd){ .fd = hfd, .events = POLLIN }; }
        int rc = poll(pfds, n, 250);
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
                tg_handle_http(cfd, &cfg);
                close(cfd);
            }
        }
    }

    if (ufd >= 0) close(ufd);
    if (hfd >= 0) close(hfd);
    return NULL;
}

static inline void tg_companion_start_ports(int stream_port, int udp_port, int http_port,
                                            volatile sig_atomic_t *exit_flag) {
    tg_companion_cfg_t *cfg = (tg_companion_cfg_t *)malloc(sizeof *cfg);
    if (!cfg) return;
    cfg->stream_port = stream_port;
    cfg->udp_port = udp_port;
    cfg->http_port = http_port;
    cfg->exit_flag = exit_flag;
    pthread_t th;
    if (pthread_create(&th, NULL, tg_companion_thread, cfg) == 0)
        pthread_detach(th);
    else
        free(cfg);
}

static inline void tg_companion_start(int stream_port, volatile sig_atomic_t *exit_flag) {
    tg_companion_start_ports(stream_port, TG_CAST_UDP_PORT, TG_CAST_HTTP_PORT, exit_flag);
}

#endif
