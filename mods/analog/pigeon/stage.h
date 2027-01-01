// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef ANALOG_PIGEON_STAGE_H
#define ANALOG_PIGEON_STAGE_H
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

/* Mirror the staging helper's mount rules in the process that uses the files.
 * A mount seen by a different shell is insufficient. */
static inline int pigeon_mount_ok(FILE *table, const char *dir) {
    char line[4096], source[256], path[1024], type[64], options[1024];
    const size_t n = strlen(dir);
    int found = 0;
    while (fgets(line, sizeof line, table)) {
        if (!strchr(line, '\n') && !feof(table)) return 0;
        if (sscanf(line, "%255s %1023s %63s %1023s", source, path, type, options) != 4) return 0;
        if (strncmp(path, dir, n)) continue;
        if (path[n] == '/') return 0;
        if (path[n]) continue;
        if (found || strcmp(source, "tmpfs") || strcmp(type, "tmpfs")) return 0;
        char *save = NULL;
        for (char *opt = strtok_r(options, ",", &save); opt; opt = strtok_r(NULL, ",", &save)) {
            if (!strcmp(opt, "noexec") || !strcmp(opt, "ro")) return 0;
            if (!strcmp(opt, "rw")) found = 1;
        }
        if (!found) return 0;
    }
    return !ferror(table) && found;
}

/* Publication ends when the receipt is in place and .incoming is gone.
 * The launcher's existing digest and live-sender checks are still required. */
static inline const char *pigeon_files_problem(const char *dir) {
    static const char *const names[] = {
        "pigeon_ondevice.sh", "die_probe", "pigeon_adb", "pigeon_iq_tx",
        "normal_volatile.img", "cp_volatile.img", "info_volatile.img", "receiver.sha256"
    };
    struct stat st;
    char path[1024];
    if (lstat(dir, &st) || !S_ISDIR(st.st_mode)) return "invalid receiver directory";
    int len = snprintf(path, sizeof path, "%s/.incoming", dir);
    if (len < 0 || (size_t)len >= sizeof path || !lstat(path, &st) || errno != ENOENT)
        return "receiver stage incomplete";
    for (unsigned i = 0; i < sizeof names / sizeof *names; ++i) {
        len = snprintf(path, sizeof path, "%s/%s", dir, names[i]);
        if (len < 0 || (size_t)len >= sizeof path || lstat(path, &st) || !S_ISREG(st.st_mode) ||
            st.st_size <= 0 || access(path, R_OK | (i < 4 ? X_OK : 0))) return names[i];
    }
    return NULL;
}
#endif
