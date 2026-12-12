/*
 * osd_fonts: the parts that need no goggles - the .dpf file (web/dpf.ts writes it), its loading,
 * and the check that makes a stored atlas safe to hand the engine. Header-only and free of tg.h
 * and Embedded Wizard, so a host driver (test/driver.c) runs exactly this code.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef OSD_FONTS_DPF_H
#define OSD_FONTS_DPF_H

#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

/* ---- the atlases ------------------------------------------------------------------ */

/* DJI's four: two per flight controller, the HD canvas (53x20, cells of 36x54) and the default
 * one (30x16, 44x66), 16 columns each; BF's hold codes 0x00-0x9F, INAV's 0x000-0x1FF. */
enum { FC_BF = 0, FC_INAV = 1, FCS = 2, ATLASES = 4 };
static const struct { const char *name; int fc; unsigned short cw, ch, rows; } ATLAS[ATLASES] = {
    { "MxDisplayPortBFHDFont", FC_BF, 36, 54, 10 },
    { "MxDisplayPortBFAutoFont", FC_BF, 44, 66, 10 },
    { "MxDisplayPortINAVHDFont", FC_INAV, 36, 54, 32 },
    { "MxDisplayPortINAVAutoFont", FC_INAV, 44, 66, 32 },
};

/* ---- EW's compressed bitmap stream -------------------------------------------- */

/* GIF-style LZW: 9..12-bit codes, least significant bit first over 32-bit little-endian words,
 * CLEAR 0x100, END 0x101, and the decoder adds its table entry one code later than a naive
 * encoder. XBmpRes carries no stream length: the engine decodes until it has the frame, so a
 * stream it is given must yield exactly that. ew_check walks a stream the way the decoder does,
 * keeping only each code's length (no pixels): 0 when it yields exactly `want` bytes and then
 * ends with END inside its `len` bytes, -1 for anything else. It reads only those bytes. */
static int ew_check(const unsigned char *src, size_t len, size_t want) {
    static unsigned short n[4096];              /* string length per code */
    for (int i = 0; i < 256; i++) n[i] = 1;
    size_t bits = (len / 4) * 32, bitpos = 0, out = 0;
    int free_code = 0x102, width = 9, prev = -1;

    for (;;) {
        if (bitpos + (size_t)width > bits) return -1;
        int c = 0;
        for (int i = 0; i < width; i++, bitpos++)
            c |= ((src[(bitpos >> 5) * 4 + ((bitpos >> 3) & 3)] >> (bitpos & 7)) & 1) << i;
        if (c == 0x101) return out == want ? 0 : -1;
        if (out == want) return -1;             /* more data where END belongs */
        if (c == 0x100) { free_code = 0x102; width = 9; prev = -1; continue; }
        if (c > free_code || (c == free_code && prev < 0)) return -1;
        size_t len_c = c == free_code ? (size_t)n[prev] + 1 : n[c];
        if (out + len_c > want) return -1;
        out += len_c;
        if (prev >= 0 && free_code < 4096) {
            n[free_code] = (unsigned short)(n[prev] + 1);
            free_code++;
            if (free_code == (1 << width) && width < 12) width++;
        }
        prev = c;
    }
}

/* ---- the file ------------------------------------------------------------------------ */

/* DPF1, u16 version, u16 count, then per sheet a 64-byte header:
 *   char name[32]; u16 cell_w, cell_h, frame_w, frame_h, cols, rows; u32 data_off */
enum { DPF_HEADER = 64, DPF_MAX_SHEETS = 8, DPF_SLACK = 16 };

typedef struct {
    char name[32];
    unsigned short cell_w, cell_h, frame_w, frame_h, cols, rows;
    unsigned int off;
    size_t end;
} dsheet;

typedef struct {
    char path[384];
    unsigned char *file;                /* len bytes, then DPF_SLACK zero bytes */
    size_t len;
    int count;
    dsheet s[DPF_MAX_SHEETS];
    signed char usable[FCS];            /* atlas_check's answer per FC: 0 unknown, 1 yes, -1 no */
} dpack;

static unsigned short rd16(const unsigned char *p) { return (unsigned short)(p[0] | (p[1] << 8)); }
static unsigned int rd32(const unsigned char *p) {
    return (unsigned int)p[0] | ((unsigned int)p[1] << 8) | ((unsigned int)p[2] << 16) |
           ((unsigned int)p[3] << 24);
}

/* Read the headers of the `len` bytes at `buf` into `p` (which keeps `buf`). 0 = a pack whose
 * every sheet is a 16-column grid of whole cells with its stream inside the file. */
static int dpf_parse(dpack *p, unsigned char *buf, size_t len) {
    if (len < 8 + DPF_HEADER || memcmp(buf, "DPF1", 4) != 0 || rd16(buf + 4) != 1) return -1;
    int count = rd16(buf + 6);
    if (count < 1 || count > DPF_MAX_SHEETS || 8 + (size_t)DPF_HEADER * count > len) return -1;
    p->file = buf;
    p->len = len;
    p->count = count;
    for (int i = 0; i < count; i++) {
        const unsigned char *h = buf + 8 + (size_t)DPF_HEADER * i;
        dsheet *s = &p->s[i];
        memcpy(s->name, h, 32);
        s->name[31] = 0;
        s->cell_w = rd16(h + 32);
        s->cell_h = rd16(h + 34);
        s->frame_w = rd16(h + 36);
        s->frame_h = rd16(h + 38);
        s->cols = rd16(h + 40);
        s->rows = rd16(h + 42);
        s->off = rd32(h + 44);
        s->end = (i + 1 < count) ? rd32(buf + 8 + (size_t)DPF_HEADER * (i + 1) + 44) : len;
        if (s->off < 8 + (size_t)DPF_HEADER * count || s->off >= len || s->end > len ||
            s->end <= s->off)
            return -1;
        if (s->cols != 16 || !s->rows || !s->cell_w || !s->cell_h ||
            (size_t)s->cell_w * s->cols != s->frame_w || (size_t)s->cell_h * s->rows != s->frame_h)
            return -1;
    }
    return 0;
}

static dsheet *pack_sheet(dpack *p, const char *name) {
    for (int i = 0; i < p->count; i++)
        if (!strcmp(p->s[i].name, name)) return &p->s[i];
    return NULL;
}

/* Whether `p` can stand in for `fc`'s two atlases as it is: exactly those two sheets, each at the
 * stock size, its stream on a word boundary and yielding exactly the frame. The answer is kept in
 * the pack, which never changes once loaded. */
static int atlas_check(dpack *p, int fc) {
    if (p->usable[fc]) return p->usable[fc] > 0 ? 0 : -1;
    int ok = p->count == 2;
    for (int i = 0; i < ATLASES && ok; i++) {
        if (ATLAS[i].fc != fc) continue;
        const dsheet *s = pack_sheet(p, ATLAS[i].name);
        ok = s && s->cell_w == ATLAS[i].cw && s->cell_h == ATLAS[i].ch && s->rows == ATLAS[i].rows &&
             s->off % 4 == 0 && (s->end - s->off) % 4 == 0 &&
             ew_check(p->file + s->off, s->end - s->off, (size_t)s->frame_w * s->frame_h * 4) == 0;
    }
    p->usable[fc] = ok ? 1 : -1;
    return ok ? 0 : -1;
}

/* ---- loaded packs ---------------------------------------------------------------- */

/* One entry per path. A pack is never freed in the mod (the engine reads its streams in place,
 * and may still be drawing from one), but a file is read whole on every load and compared with its
 * entry: different bytes (an upload replaced, even with the same size and timestamp) are parsed
 * into a new pack that takes the path's slot. So an unchanged file is the same entry, and the table
 * never fills up. */
enum { MAX_PACKS = 32 };

static dpack *g_pack[MAX_PACKS];
static int g_npack;

/* The pack at `path` as the file is now, or NULL (missing, unreadable or not a pack). An entry it
 * replaces goes to *displaced, if given, for the caller to free; the mod passes NULL and keeps it.
 * The buffer has DPF_SLACK zero bytes past the file: the engine has only ever been handed streams
 * with memory after them, and reads 32-bit words. */
static dpack *pack_load(const char *path, dpack **displaced) {
    if (displaced) *displaced = NULL;
    struct stat st;
    if (stat(path, &st) != 0 || st.st_size < 8 + DPF_HEADER) return NULL;
    unsigned char *buf = calloc(1, (size_t)st.st_size + DPF_SLACK);
    if (!buf) return NULL;
    int fd = open(path, O_RDONLY);
    if (fd < 0) { free(buf); return NULL; }
    size_t got = 0;
    while (got < (size_t)st.st_size) {
        ssize_t n = read(fd, buf + got, (size_t)st.st_size - got);
        if (n <= 0) break;
        got += (size_t)n;
    }
    close(fd);
    if (got != (size_t)st.st_size) { free(buf); return NULL; }

    int slot = -1;
    for (int i = 0; i < g_npack; i++)
        if (!strcmp(g_pack[i]->path, path)) { slot = i; break; }
    if (slot >= 0 && g_pack[slot]->len == got && !memcmp(g_pack[slot]->file, buf, got)) {
        free(buf);
        return g_pack[slot];
    }
    if (slot < 0 && g_npack >= MAX_PACKS) { free(buf); return NULL; }

    dpack *p = calloc(1, sizeof *p);
    if (!p || dpf_parse(p, buf, got) != 0) {
        free(buf);
        free(p);
        return NULL;
    }
    snprintf(p->path, sizeof p->path, "%s", path);
    if (slot < 0) {
        g_pack[g_npack++] = p;
    } else {
        if (displaced) *displaced = g_pack[slot];
        g_pack[slot] = p;
    }
    return p;
}

#endif
