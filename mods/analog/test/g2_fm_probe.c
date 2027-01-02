// SPDX-License-Identifier: AGPL-3.0-or-later
/* Standalone G2 receiver diagnostic. Run only from a private tmpfs directory
 * with analog_view stopped and the receive-only Pigeon sender already running.
 * Keeps the last three 250 ms FM windows and a 6 ms snapshot per second
 * throughout the run in RAM. Create "done" to stop after a complete window.
 * start_us and end_us mark first/last nonempty USB completion on the G2
 * monotonic clock, not the RF sample clock. See g2_fm_verify.py. */
#ifdef G2_PROBE_FIXTURE
#include "../view/pigeon_stream.h"
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#else
#include "../capture_pigeon.c"
#include <sys/vfs.h>
#endif
#include <sys/mman.h>

#define WINDOW (PIGEON_RATE / 4u)
#define NSLOTS 3
#define SECONDS 150u
#define SNAPSHOT (PIGEON_RATE * 6u / 1000u)
static int timeline;
static unsigned char *out;
static int count;
static size_t filled;
static uint64_t started, next;
static int collecting;
static uint32_t checksum;

/* A rolling slot can change during collection on the host. Check the whole
 * copy, not just the timeline prefix. Bound the sums between reductions. */
static uint32_t adler(uint32_t sum, const unsigned char *p, size_t n) {
    uint32_t a = sum & 65535u, b = sum >> 16;
    while (n) {
        size_t chunk = n < 4096 ? n : 4096;
        n -= chunk;
        while (chunk--) { a += *p++; b += a; }
        a %= 65521u;
        b %= 65521u;
    }
    return (b << 16) | a;
}

static int sample(const unsigned char *p, size_t n, uint64_t now) {
    if (!n) return 0;
    if (!collecting && now >= next) {
        next = now + 1000000;
        collecting = 1;
        started = now;
        filled = 0;
        checksum = 1;
    }
    if (!collecting) return 0;
    if (n > WINDOW - filled) n = WINDOW - filled;
    memcpy(out + filled, p, n);
    checksum = adler(checksum, out + filled, n);
    filled += n;
    if (filled == WINDOW) {
        char filename[24];
        if (write(timeline, out, SNAPSHOT) != SNAPSHOT) return -1;
        snprintf(filename, sizeof filename, "fm%d.s8", count++ % NSLOTS);
        if (rename("capture.tmp", filename)) return -1;
        munmap(out, WINDOW);
        out = NULL;
        collecting = 0;
        printf("saved %s at %ld %u bytes in %llu us snapshot=%d start_us=%llu end_us=%llu adler32=%08x\n",
               filename, (long)time(NULL), WINDOW, (unsigned long long)(now-started), count-1,
               (unsigned long long)started, (unsigned long long)now, (unsigned)checksum);
    }
    return 0;
}
static int prepare(void) {
    int fd = open("capture.tmp", O_RDWR|O_CREAT|O_EXCL|O_CLOEXEC, 0600);
    if (fd < 0) return -1;
    if (ftruncate(fd, WINDOW)) { close(fd); return -1; }
    out = mmap(NULL, WINDOW, PROT_READ|PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    return out == MAP_FAILED ? -1 : 0;
}
#ifndef G2_PROBE_FIXTURE
int main(void) {
    struct statfs fs;
    setbuf(stdout, NULL);
    if (statfs(".", &fs) || fs.f_type != 0x01021994 ||
        (uint64_t)fs.f_bavail * fs.f_bsize < (NSLOTS+1)*WINDOW + SECONDS*SNAPSHOT + 65536u ||
        sysfs_num("2-1:1.6", "bInterfaceSubClass", 16) != 0x42) return 2;
    const char *why;
    R.fd = attach(&why);
    if (R.fd < 0) { fprintf(stderr, "%s\n", why); return 3; }
    timeline = open("timeline.s8", O_CREAT|O_EXCL|O_WRONLY|O_CLOEXEC, 0600);
    if (timeline < 0) return 4;
    R.buf = malloc(URBS * URB_SIZE);
    if (!R.buf || prepare()) return 4;
    for (unsigned i=0; i<URBS; i++) if (submit(i)) return 5;
    uint64_t begin = now_us(), prev = begin, last = begin, bytes = 0, gap = 0;
    unsigned head = 0, short_reads = 0, repeated = 0;
    int rc = 0;
    while (now_us()-begin < SECONDS*1000000u) {
        struct usbdevfs_urb *u = NULL;
        if (ioctl(R.fd, USBDEVFS_REAPURBNDELAY, &u)) {
            if (errno == EINTR) continue;
            if (errno != EAGAIN || now_us() - last > 2000000) { rc=6; break; }
            struct pollfd wait = { R.fd, POLLOUT, 0 };
            poll(&wait, 1, 20);
            continue;
        }
        if (!u || u!=&R.urb[head] || u->status || u->actual_length < 0 || u->actual_length > URB_SIZE) { rc=7; break; }
        uint64_t now = now_us();
        if (now-last > gap) gap = now-last;
        last = now;
        unsigned n = (unsigned)u->actual_length;
        if (n!=URB_SIZE) short_reads++;
        bytes += n;
        /* Report the same blocks the live receiver would skip, while
         * saving the original bytes for offline comparison. */
        for (unsigned i = 0; i < n; i += PHASE_BLOCK) {
            unsigned len = n-i < PHASE_BLOCK ? n-i : PHASE_BLOCK;
            if (pigeon_repeated(&R.history, (const int8_t *)u->buffer + i, len)) repeated += len;
        }
        if (sample(u->buffer,n,now) || submit(head)) { rc=8; break; }
        head = (head+1)%URBS;
        if (!collecting && !out && !access("done", F_OK)) break;
        if (!out && prepare()) { rc=9; break; }
        if (now-prev >= 1000000) {
            printf("t=%llu kBps=%llu maxgap_us=%llu short=%u repeated_samples=%u\n", (unsigned long long)((now-begin)/1000000),
                (unsigned long long)(bytes*1000/(now-prev)), (unsigned long long)gap, short_reads, repeated);
            bytes=gap=short_reads=repeated=0;
            prev=now;
        }
    }
    close(R.fd);
    close(timeline);
    if (out && out!=MAP_FAILED) munmap(out, WINDOW);
    unlink("capture.tmp");
    printf("probe ended rc=%d\n",rc);
    return rc;
}
#endif
