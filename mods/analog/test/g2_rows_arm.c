// SPDX-License-Identifier: AGPL-3.0-or-later
/* Native or QEMU virt test. No DJI firmware or board peripherals. The host places
 * the synthetic signal in guest RAM. Only the exit status leaves the VM. */
#include "../pigeon/transport.h"
#include "../pigeon/field.h"
#ifdef HOST_TEST
#include <stdio.h>
#include <stdlib.h>
#else

/* This bare VM starts with strict alignment. The Linux process has libc,
 * but newlib's assembly routines can issue unaligned halfword reads. */
void *memcpy(void *dst, const void *src, size_t n) {
    uint8_t *p = dst;
    const uint8_t *q = src;
    while (n--) *p++ = *q++;
    return dst;
}
void *memset(void *dst, int value, size_t n) {
    uint8_t *p = dst;
    while (n--) *p++ = (uint8_t)value;
    return dst;
}
int memcmp(const void *a, const void *b, size_t n) {
    const uint8_t *p = a, *q = b;
    for (size_t i = 0; i < n; ++i) if (p[i] != q[i]) return p[i] - q[i];
    return 0;
}

#endif
static pr_probe probe;
static field_t expanded;
static pr_video video;
static unsigned writes;
static uint8_t first[PR_RECORD];
typedef int i32;
typedef unsigned u32;
typedef signed char i8;
#define USB_BATCH_BYTES 92160U
static i32 write_all_usb(i32 fd, const i8 *buf, u32 n, u32 *elapsed);
#include "../pigeon/sender_adapter.h"
static pr_receiver rx, monitor;
static unsigned seen, bad, height;

static int picture(void *ctx, const uint8_t *p, unsigned n) {
    (void)ctx;
    if (n != height * PR_WIDTH * 3 / 2) { bad++; return 1; }
    const uint8_t *y = p + 80 * PR_WIDTH, *uv = p + (height+40)*PR_WIDTH;
    int grey = 0, white = 0, u = 0, v = 0;
    for (int i = 120; i < 160; i++) {
        grey += y[i]; white += y[i+300];
        u += uv[2*i]-128; v += uv[2*i+1]-128;
    }
    if (white-grey < 40*60 || grey < 40*60 || (u<0?-u:u)+(v<0?-v:v) < 40*10) bad++;
    uint64_t t = (seen + 1) * 20000;
    if (!pr_track(&video, height, rx.field, t) || pr_track(&video, height, rx.field, t)) bad++;
    pr_expand(&expanded, p, height, t);
    if (expanded.h != (int)height || expanded.t_us != t ||
        expanded.y[80][0] != y[0] || expanded.y[80][639] != y[519] ||
        expanded.c[0][80][0] != uv[0] || expanded.c[1][81][319] != uv[519]) bad++;
    seen++;
    return 0;
}
/* Replace only the final byte sink. Exercise the actual sender adapter. */
static i32 write_all_usb(i32 fd, const i8 *buf, u32 n, u32 *elapsed) {
    if (fd != 7) return -1;
    if (!n || n > 15360 || n % PR_RECORD || !(n % 512)) bad++;
    if (!writes++) memcpy(first, buf, PR_RECORD);
    *elapsed += 1;
    const uint8_t *p = (const uint8_t *)buf;
    for (unsigned off = 0; off < n;) {
        unsigned m = 1 + (off + writes*173) % 2113;
        if (m > n-off) m = n-off;
        int kind = pr_identify(&probe, p+off, m);
        if (kind != PR_PENDING && kind != PR_ROWS) bad++;
        pr_receive(&monitor, p+off, m, NULL, NULL);
        pr_receive(&rx, p+off, m, picture, NULL);
        off += m;
    }
    return (i32)n;
}
#ifdef HOST_TEST
static int8_t input_bytes[2*3840000];
static void done(unsigned result) { exit(result); }
#else
static void __attribute__((noreturn)) done(unsigned result) {
    unsigned block[2] = {0x20026, result};
    register unsigned op asm("r0") = 0x20; /* SYS_EXIT_EXTENDED */
    register unsigned *args asm("r1") = block;
    asm volatile("svc 0x123456" : : "r"(op), "r"(args) : "memory");
    for (;;) {}
}
#endif
static int8_t silence[USB_BATCH_BYTES];
static pr_probe extra;
static void run_inputs(const int8_t *input) {
    u32 elapsed = 0;
    pr_sender_init(&row_tx, 0, row_write, &row_output);
    for (int i = 0; i < 3; ++i)
        if (row_batch(7, silence, sizeof silence, &elapsed) != sizeof silence) done(6);
    if (rx.samples != 2*USB_BATCH_BYTES || rx.pairs || rx.locked) done(18);
    if (elapsed != 3 || seen || rx.complete || rx.batches != 3 || probe.kind != PR_ROWS) done(7);
    for (int i = 0; i < 4; i++) pr_identify(&extra, first, sizeof first);
    if (extra.kind != PR_BAD) done(8);
    memset(&extra, 0, sizeof extra);
    first[12] ^= 1;
    for (int i = 0; i < 4; i++) pr_identify(&extra, first, sizeof first);
    if (extra.kind != PR_RAW) done(9);
    pr_receive(&rx, first, sizeof first, picture, NULL);
    if (rx.discarded != 1 || seen) done(10);
    first[12] ^= 1;
    first[100] ^= 7;
    memset(&extra, 0, sizeof extra);
    for (int i = 0; i < 4; i++) pr_identify(&extra, first, sizeof first);
    if (extra.kind != PR_BAD) done(20);
    first[100] ^= 7;
    rx.next = 2;
    pr_receive(&rx, first, sizeof first, picture, NULL);
    if (rx.holes != 1 || rx.next || rx.discarded != 2) done(11);
    if (row_batch(-1, silence, sizeof silence, &elapsed) >= 0 ||
        row_batch(7, silence, sizeof silence, &elapsed) >= 0) done(12);
    for (int pass = 0; pass < 2; pass++) {
        height = pass ? 288 : 240;
        seen = 0;
        memset(&rx, 0, sizeof rx);
        memset(&monitor, 0, sizeof monitor);
        memset(&probe, 0, sizeof probe);
        memset(&video, 0, sizeof video);
        pr_sender_init(&row_tx, 0, row_write, &row_output);
        memset(&extra, 0, sizeof extra);
        if (pr_identify(&extra, (const uint8_t *)input, USB_BATCH_BYTES) != PR_RAW) done(13);
        for (unsigned i = 0; i < 3840000;) {
            unsigned count = 3840000-i < USB_BATCH_BYTES ? 3840000-i : USB_BATCH_BYTES;
            if (row_batch(7, input+i, count, &elapsed) != (int)count) done(1);
            i += count;
        }
        if (probe.kind != PR_ROWS || rx.batches != 42 || rx.holes || bad || rx.discarded) done(2+pass);
        if (seen != (pass ? 8u : 12u)) done(4+pass);
        if (monitor.batches != 42 || monitor.holes || monitor.complete) done(21);
        if (rx.samples != 41*USB_BATCH_BYTES || rx.repeated || !rx.vertical ||
            !rx.lines || !rx.on_time || !rx.pairs || rx.locked != 3) done(19);
        if (video.streak != 3 || pr_fresh(&video, video.last+100000)) done(14);
        pr_expand(&expanded, NULL, height, video.last+100000);
        if (expanded.y[80][350] != 16 || expanded.c[1][81][319] != 128) done(15);
        input += 3840000;
    }
    done(0);
}
#ifdef HOST_TEST
int main(void) {
    if (fread(input_bytes, 1, sizeof input_bytes, stdin) != sizeof input_bytes) return 16;
    run_inputs(input_bytes);
    return 17;
}
#else
void run(void) { run_inputs((const int8_t *)0x41000000); }
/* Generic Cortex-A7 virt machine, 128 MiB of zero-filled RAM at 0x40000000. */
__asm__(".arm\n.global _start\n_start:\n"
        "ldr sp, =0x40800000\n"
        "mrc p15,0,r0,c1,c0,2\norr r0,r0,#0xf00000\nmcr p15,0,r0,c1,c0,2\nisb\n"
        "mov r0,#0x40000000\nvmsr fpexc,r0\nb run\n");
#endif
