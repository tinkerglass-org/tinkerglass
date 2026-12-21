/* User-replaceable SD-card MP4 selection. No file-size cap; metadata only.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_BACKGROUND_WALLPAPER_MEDIA_H
#define TG_BACKGROUND_WALLPAPER_MEDIA_H

#include "mp4.h"
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static inline int bg_wallpaper_media_probe(const char *primary, const char *legacy,
                                           char *path, size_t path_cap,
                                           struct stat *media_stat,
                                           uint64_t *duration_ms)
{
    const char *candidates[2] = { primary, legacy };
    if (!primary || !legacy || !path || !path_cap || !media_stat || !duration_ms) return 0;
    for (unsigned i = 0; i < 2; ++i) {
        int fd = open(candidates[i], O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
        if (fd < 0) continue;
        struct stat st;
        uint64_t duration = 0;
        int valid = fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > 0 &&
                    bg_mp4_duration_ms(fd, (uint64_t)st.st_size, &duration) == 0 &&
                    duration > 0 && duration <= (uint64_t)INT_MAX;
        close(fd);
        if (!valid) continue;
        int n = snprintf(path, path_cap, "%s", candidates[i]);
        if (n < 0 || (size_t)n >= path_cap) return 0;
        *media_stat = st;
        *duration_ms = duration;
        return 1;
    }
    return 0;
}

static inline int bg_wallpaper_media_same(const struct stat *a, const char *a_path,
                                          const struct stat *b, const char *b_path)
{
    return a && b && a_path && b_path && !strcmp(a_path,b_path) &&
           a->st_dev==b->st_dev && a->st_ino==b->st_ino &&
           a->st_size==b->st_size && a->st_mtime==b->st_mtime &&
           a->st_ctime==b->st_ctime;
}

#endif
