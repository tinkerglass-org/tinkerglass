// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_G2_TOUCH_H
#define TG_G2_TOUCH_H
#include <linux/input.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

/* The same event number can be wheel_keys on another G2 boot. Check the
 * actual descriptor, including type-B contact tracking and both axes. */
static inline int g2_touch_matches(const char *name, const unsigned char *axes) {
    const int required[] = { ABS_MT_SLOT, ABS_MT_TRACKING_ID, ABS_MT_POSITION_X, ABS_MT_POSITION_Y };
    if (strcmp(name, TG_G2_KEY_TOUCH_NAME)) return 0;
    for (unsigned i = 0; i < sizeof required / sizeof required[0]; i++)
        if (!(axes[required[i] / 8] & (1u << (required[i] % 8)))) return 0;
    return 1;
}

static inline int g2_touch_fd(int fd) {
    char name[80] = "";
    unsigned char axes[(ABS_MAX + 8) / 8] = {0};
    return syscall(__NR_ioctl, fd, EVIOCGNAME(sizeof name - 1), name) >= 0 &&
        !strcmp(name, TG_G2_KEY_TOUCH_NAME) &&
        syscall(__NR_ioctl, fd, EVIOCGBIT(EV_ABS, sizeof axes), axes) >= 0 &&
        g2_touch_matches(name, axes);
}
#endif
