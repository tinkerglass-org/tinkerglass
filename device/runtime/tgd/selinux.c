/*
 * `tgd boot`'s switch to SELinux permissive, after every boot gate (docs/safety.md,
 * I8; why: docs/architecture.md). DJI's `setenforce 0` is reachable only through
 * its ADB-enable handler, so this clears the enforce byte through /dev/mem, which
 * dji_services may map, as the host does (selinux.ts), at the addresses of the
 * goggles' own model only. RAM only.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#include "tgd.h"

/* The model row whose product device the goggles report; -1 for goggles no row names. */
static int model_row(char *product, size_t n) {
    static const char *const products[] = TG_MODEL_PRODUCT_DEVICE;
    if (plat_prop_get(TG_INIT_MODEL_PROPERTY, product, n) <= 0) return -1;
    for (int i = 0; i < TG_MODEL_COUNT; i++)
        if (strcmp(product, products[i]) == 0) return i;
    return -1;
}

int selinux_boot_permissive(void) {
    static const uint32_t addrs[TG_MODEL_COUNT][TG_SELINUX_STATE_MAX] = TG_SELINUX_STATE,
                          sigs[TG_MODEL_COUNT][TG_SELINUX_SIGNATURE_MAX] = TG_SELINUX_SIGNATURE;
    static const int addr_n[] = TG_SELINUX_STATE_COUNT, sig_n[] = TG_SELINUX_SIGNATURE_COUNT,
                     offsets[] = TG_SELINUX_ENFORCE_OFFSET;
    char product[128];
    int m = model_row(product, sizeof product);
    if (m < 0 || addr_n[m] == 0) {
        tgc_log('W', "tgd", "boot: no selinux_state address is known for %s=%s",
                TG_INIT_MODEL_PROPERTY, product[0] ? product : "(unset)");
        return -1;
    }
    char p[TGC_PATH_MAX];
    P(p, TG_PATH_DEV_MEM);
    int fd = open(p, O_RDWR | O_SYNC | O_CLOEXEC);
    if (fd < 0) {
        tgc_log('W', "tgd", "boot: cannot open %s: %s", TG_PATH_DEV_MEM, strerror(errno));
        return -1;
    }
    long page = sysconf(_SC_PAGESIZE);
    int rc = -1;
    for (int i = 0; i < addr_n[m] && rc < 0; i++) {
        uint32_t a = addrs[m][i], base = a & ~(uint32_t)(page - 1);
        size_t len = (a - base) + 4 + (size_t)offsets[m];
        uint8_t *mm = mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, (off_t)base);
        if (mm == MAP_FAILED) {
            tgc_log('W', "tgd", "boot: cannot map 0x%x: %s", (unsigned)base, strerror(errno));
            continue;
        }
        uint32_t word = *(volatile uint32_t *)(mm + (a - base));
        for (int s = 0; s < sig_n[m]; s++) {
            if (word != sigs[m][s]) continue;
            *(volatile uint8_t *)(mm + (a - base) + offsets[m]) = 0;
            tgc_log('I', "tgd", "boot: SELinux permissive (selinux_state at 0x%x)", (unsigned)a);
            rc = 0;
            break;
        }
        munmap(mm, len);
    }
    close(fd);
    if (rc < 0) tgc_log('W', "tgd", "boot: no known selinux_state address matched");
    return rc;
}
