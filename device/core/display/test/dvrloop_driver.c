/* SPDX-License-Identifier: AGPL-3.0-or-later */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "../dvrloop.h"

typedef struct {
    uint64_t bsize;
    uint64_t total_bytes;
    uint64_t free_bytes;
    unsigned long flags;
    int fail_errno;
    int calls;
    const char *dcim_dir;
    uint64_t tracked_base_free;
} fake_fs;

static uint64_t sum_regular_sizes(const char *dir) {
    uint64_t sum = 0;
    DIR *dp = opendir(dir);
    if (!dp) return 0;
    struct dirent *de;
    while ((de = readdir(dp)) != NULL) {
        if (!de->d_name[0] || de->d_name[0] == '.') continue;
        char full[512];
        int n = snprintf(full, sizeof full, "%s/%s", dir, de->d_name);
        if (n <= 0 || (size_t)n >= sizeof full) continue;
        struct stat st;
        if (lstat(full, &st) != 0) continue;
        if (S_ISDIR(st.st_mode)) sum += sum_regular_sizes(full);
        else if (S_ISREG(st.st_mode) && st.st_size > 0) sum += (uint64_t)st.st_size;
    }
    closedir(dp);
    return sum;
}

static int fake_statvfs(const char *path, struct statvfs *out, void *ctx) {
    (void)path;
    fake_fs *fs = (fake_fs *)ctx;
    fs->calls++;
    if (fs->fail_errno) {
        errno = fs->fail_errno;
        return -1;
    }
    memset(out, 0, sizeof *out);
    uint64_t used = fs->dcim_dir ? sum_regular_sizes(fs->dcim_dir) : 0;
    uint64_t freeb = fs->tracked_base_free >= used ? fs->tracked_base_free - used : 0;
    if (!fs->dcim_dir) freeb = fs->free_bytes;
    out->f_bsize = (unsigned long)fs->bsize;
    out->f_frsize = (unsigned long)fs->bsize;
    out->f_blocks = (fsblkcnt_t)(fs->total_bytes / fs->bsize);
    out->f_bavail = (fsblkcnt_t)(freeb / fs->bsize);
    out->f_bfree = out->f_bavail;
    out->f_flag = fs->flags;
    return 0;
}

static int parse_u64(const char *s, uint64_t *out) {
    char *end = NULL;
    unsigned long long v = strtoull(s, &end, 10);
    if (end == s || *end != '\0') return -1;
    *out = (uint64_t)v;
    return 0;
}

int main(int argc, char **argv) {
    if (argc < 2) return 2;
    if (!strcmp(argv[1], "natcmp") && argc == 4) {
        int c = dvr_natcmp(argv[2], argv[3]);
        printf("%d\n", c < 0 ? -1 : c > 0 ? 1 : 0);
        return 0;
    }
    if (!strcmp(argv[1], "parse")) {
        if (argc == 4 && !strcmp(argv[2], "bool")) {
            printf("%d\n", dvr_parse_bool(argv[3]));
            return 0;
        }
        if (argc == 4 && !strcmp(argv[2], "gb")) {
            printf("%d\n", dvr_parse_gb(argv[3], 1, 1, 16));
            return 0;
        }
        return 2;
    }
    if (!strcmp(argv[1], "sched") && argc == 11) {
        dvr_sched_in in = {
            .enabled = atoi(argv[2]),
            .rec_known = atoi(argv[3]),
            .rec_active = atoi(argv[4]),
            .was_rec_active = atoi(argv[5]),
            .config_changed = atoi(argv[6]),
            .elapsed_ms = atoll(argv[7]),
            .poll_ms = atoll(argv[8]),
            .fallback_ms = atoll(argv[9]),
            .free_dropped = atoi(argv[10]),
        };
        printf("%d\n", dvr_should_check(&in));
        return 0;
    }
    if (!strcmp(argv[1], "run") && argc == 12) {
        uint64_t total_b = 0, free_b = 0, reserve_b = 0;
        if (parse_u64(argv[4], &total_b) || parse_u64(argv[5], &free_b) || parse_u64(argv[6], &reserve_b))
            return 2;
        uint64_t cur_used = sum_regular_sizes(argv[3]);
        fake_fs fs = {
            .bsize = 1024,
            .total_bytes = total_b,
            .free_bytes = free_b,
            .flags = strcmp(argv[10], "ro") == 0 ? ST_RDONLY : 0,
            .fail_errno = 0,
            .calls = 0,
            .dcim_dir = argv[3],
            .tracked_base_free = free_b + cur_used,
        };
        dvr_loop_cfg cfg = {
            .sdcard_root = argv[2],
            .dcim_dir = argv[3],
            .reserve_bytes = reserve_b,
            .min_age_s = atoll(argv[7]),
            .max_delete = atoi(argv[8]),
            .require_mount = atoi(argv[9]),
            .now_wall = (time_t)atoll(argv[11]),
            .statvfs_fn = fake_statvfs,
            .statvfs_ctx = &fs,
        };
        dvr_loop_report rep = dvr_loop_run(&cfg);
        printf("result=%s videos=%d sidecars=%d freed=%llu before=%llu after=%llu total=%d calls=%d\n",
               dvr_result_name(rep.result),
               rep.deleted_videos,
               rep.deleted_sidecars,
               (unsigned long long)rep.freed_bytes,
               (unsigned long long)rep.free_before,
               (unsigned long long)rep.free_after,
               rep.total_videos,
               fs.calls);
        return 0;
    }
    return 2;
}
