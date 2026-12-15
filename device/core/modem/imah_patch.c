/*
 * imah_patch.c — pure-C Sparrow2 IM*H v2 door builder, CTR-bitflip cp.img patcher, and dji.json
 * rewriter for the O4 Air Unit (za530, build 29696).
 *
 * No DJI firmware bytes or keys appear here: cp.img is patched in place on the device by XORing
 * the 4-byte get_policy site with (old_plain ^ new_plain) and adjusting plain_cksum, payload
 * SHA-256 and encr_cksum, gated on the stock container's SHA-256.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include "imah_patch.h"

#include <stdio.h>
#include <string.h>

#include "gen/tg_core.modem_contract.h"

#define RSA_SIG_SIZE 0x180u
#define CHUNK_PAD 32u

static inline uint32_t get_u32(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static inline void put_u16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xffu);
    p[1] = (uint8_t)(v >> 8);
}

static inline void put_u32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xffu);
    p[1] = (uint8_t)((v >> 8) & 0xffu);
    p[2] = (uint8_t)((v >> 16) & 0xffu);
    p[3] = (uint8_t)(v >> 24);
}

static inline void put_u64(uint8_t *p, uint64_t v) {
    put_u32(p, (uint32_t)(v & 0xffffffffu));
    put_u32(p + 4, (uint32_t)(v >> 32));
}

int o4_profile_to_policy(const char *name) {
    if (!name || !*name) return -2;
    if (!strcmp(name, "stock")) return -1;
    if (!strcmp(name, "standard")) return 0;
    if (!strcmp(name, "long_range")) return 1;
    if (!strcmp(name, "adaptive")) return 3;
    return -2;
}

const char *o4_policy_to_name(int policy) {
    switch (policy) {
    case -1: return "stock";
    case 0:  return "standard";
    case 1:  return "long_range";
    case 3:  return "adaptive";
    default: return "unknown";
    }
}

/* ---- SHA-256 (FIPS 180-4) -------------------------------------------------- */

static const uint32_t K256[64] = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
    0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
    0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
    0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
    0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
    0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
    0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
    0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
};

static inline uint32_t rotr32(uint32_t x, unsigned n) { return (x >> n) | (x << (32u - n)); }

static void sha256_block(uint32_t s[8], const uint8_t b[64]) {
    uint32_t w[64];
    for (int i = 0; i < 16; i++) {
        w[i] = ((uint32_t)b[i * 4] << 24) | ((uint32_t)b[i * 4 + 1] << 16) |
               ((uint32_t)b[i * 4 + 2] << 8) | (uint32_t)b[i * 4 + 3];
    }
    for (int i = 16; i < 64; i++) {
        uint32_t s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
        uint32_t s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = s[0], bv = s[1], c = s[2], d = s[3], e = s[4], f = s[5], g = s[6], h = s[7];
    for (int i = 0; i < 64; i++) {
        uint32_t S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        uint32_t ch = (e & f) ^ (~e & g);
        uint32_t t1 = h + S1 + ch + K256[i] + w[i];
        uint32_t S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        uint32_t maj = (a & bv) ^ (a & c) ^ (bv & c);
        uint32_t t2 = S0 + maj;
        h = g; g = f; f = e; e = d + t1;
        d = c; c = bv; bv = a; a = t1 + t2;
    }
    s[0] += a; s[1] += bv; s[2] += c; s[3] += d;
    s[4] += e; s[5] += f; s[6] += g; s[7] += h;
}

void o4_sha256(const uint8_t *data, size_t len, uint8_t out[32]) {
    uint32_t s[8] = {
        0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
        0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u,
    };
    size_t i = 0;
    for (; i + 64 <= len; i += 64) sha256_block(s, data + i);
    uint8_t blk[64];
    memset(blk, 0, sizeof blk);
    size_t rem = len - i;
    if (rem) memcpy(blk, data + i, rem);
    blk[rem] = 0x80u;
    if (rem >= 56) {
        sha256_block(s, blk);
        memset(blk, 0, sizeof blk);
    }
    uint64_t bits = (uint64_t)len * 8u;
    for (int j = 0; j < 8; j++) blk[63 - j] = (uint8_t)(bits >> (j * 8));
    sha256_block(s, blk);
    for (int j = 0; j < 8; j++) {
        out[j * 4]     = (uint8_t)(s[j] >> 24);
        out[j * 4 + 1] = (uint8_t)(s[j] >> 16);
        out[j * 4 + 2] = (uint8_t)(s[j] >> 8);
        out[j * 4 + 3] = (uint8_t)(s[j] & 0xffu);
    }
}

void o4_hex(const uint8_t *data, size_t len, char *out) {
    static const char H[] = "0123456789abcdef";
    for (size_t i = 0; i < len; i++) {
        out[i * 2]     = H[data[i] >> 4];
        out[i * 2 + 1] = H[data[i] & 0x0fu];
    }
    out[len * 2] = 0;
}

/* Complete 4-byte little-endian words only (matches LK's len >> 2 wordsum loop). */
uint32_t o4_wordsum(const uint8_t *data, size_t len) {
    uint32_t sum = 0;
    for (size_t i = 0; i + 4 <= len; i += 4) sum += get_u32(data + i);
    return sum;
}

/* ---- LK keyless copy-door image builder ------------------------------------ */

typedef struct {
    uint32_t addr;
    uint32_t len;
    uint8_t data[4];
} door_write;

static int build_door_image(const door_write *ops, size_t nops, uint8_t *out, size_t cap) {
    const uint32_t n_total = (uint32_t)TG_DOOR_MAX_CHUNKS;
    const uint32_t hsize = 0xc0u + 0x20u * n_total;   /* 0x4c0 */
    const uint32_t psize = n_total * CHUNK_PAD;       /* 0x400 */
    const uint32_t total = hsize + RSA_SIG_SIZE + psize;
    if (nops > n_total || cap < total || total != O4_DOOR_IMAGE_SIZE) return -1;

    memset(out, 0, total);
    uint8_t *hdr = out;
    uint8_t *payload = out + hsize + RSA_SIG_SIZE;

    const uint32_t payload_start = hsize + RSA_SIG_SIZE;
    const uint32_t base = (uint32_t)TG_DOOR_PROBE_BASE;
    uint32_t plain_cksum = 0;

    for (uint32_t i = 0; i < n_total; i++) {
        uint8_t *meta = hdr + 0xc0u + i * 0x20u;
        memcpy(meta, "BLLK", 4);
        if (i < nops) {
            uint32_t off = i * CHUNK_PAD;
            memcpy(payload + off, ops[i].data, ops[i].len);
            plain_cksum += o4_wordsum(ops[i].data, ops[i].len);
            put_u32(meta + 4, off);
            put_u32(meta + 8, ops[i].len);
            put_u32(meta + 12, 0);
            put_u64(meta + 16, ops[i].addr);
        } else {
            /* No-op copy: scratch -> scratch inside the download buffer.
             * LK computes src = base + payload_start + off (32-bit wrap), so
             * off = (scratch - base - payload_start) wraps back to scratch. */
            uint32_t scratch = base + 8u;
            uint32_t off = (uint32_t)(scratch - base - payload_start);
            put_u32(meta + 4, off);
            put_u32(meta + 8, 1);
            put_u32(meta + 12, 0);
            put_u64(meta + 16, scratch);
        }
    }

    memcpy(hdr + 0x00, "IM*H", 4);
    put_u32(hdr + 0x04, 2);
    put_u32(hdr + 0x08, total);
    put_u32(hdr + 0x0c, (uint32_t)TG_DOOR_IMAH_FLAGS);
    put_u32(hdr + 0x10, hsize);
    put_u32(hdr + 0x14, RSA_SIG_SIZE);
    put_u32(hdr + 0x18, psize);
    put_u32(hdr + 0x1c, total);
    put_u16(hdr + 0x24, 3);
    put_u16(hdr + 0x26, 0);
    memcpy(hdr + 0x28, "PRAK", 4);
    memcpy(hdr + 0x2c, "TBIE", 4);
    memcpy(hdr + 0x40, "dsp", 3);
    memcpy(hdr + 0x60, "TBLD", 4);
    put_u32(hdr + 0x64, 0);
    put_u32(hdr + 0x68, 0x20261215u);
    put_u32(hdr + 0x6c, 0);
    put_u64(hdr + 0x90, (uint32_t)TG_DOOR_ENTRY_ADDR);
    put_u32(hdr + 0x98, plain_cksum);
    put_u32(hdr + 0x9c, n_total);
    o4_sha256(payload, psize, hdr + 0xa0);

    uint32_t encr = (uint32_t)(0u - (o4_wordsum(hdr, hsize) + o4_wordsum(payload, psize)));
    put_u32(hdr + 0x6c, encr);
    return (int)total;
}

int o4_build_door_patch5(uint8_t *out, size_t cap) {
    door_write ops[3];
    memset(ops, 0, sizeof ops);
    ops[0].addr = (uint32_t)TG_DOOR_SITE_POOL_ADDR;
    ops[0].len = 4;
    put_u32(ops[0].data, (uint32_t)TG_DOOR_SITE_POOL_VAL);

    ops[1].addr = (uint32_t)TG_DOOR_SITE_LDR_ADDR;
    ops[1].len = 2;
    put_u16(ops[1].data, (uint16_t)TG_DOOR_SITE_LDR_VAL);

    ops[2].addr = (uint32_t)TG_DOOR_SITE_MOVW_ADDR;
    ops[2].len = 4;
    put_u32(ops[2].data, (uint32_t)TG_DOOR_SITE_MOVW_614);

    return build_door_image(ops, 3, out, cap);
}

int o4_build_door_flip616(uint8_t *out, size_t cap) {
    door_write op;
    memset(&op, 0, sizeof op);
    op.addr = (uint32_t)TG_DOOR_SITE_MOVW_ADDR;
    op.len = 4;
    put_u32(op.data, (uint32_t)TG_DOOR_SITE_MOVW_616);
    return build_door_image(&op, 1, out, cap);
}

/* ---- AES-CTR bitflip patcher for stock cp.img ------------------------------ */

static void set_err(char *err, size_t cap, const char *msg) {
    if (err && cap) snprintf(err, cap, "%s", msg);
}

int o4_patch_cp_container_unchecked(uint8_t *buf, size_t len, int policy, char *err, size_t err_cap) {
    if (policy != 0 && policy != 1 && policy != 3) {
        set_err(err, err_cap, "unsupported TDD policy (allowed: 0, 1, 3)");
        return -1;
    }
    if (!buf || len < 0xe0u || memcmp(buf, "IM*H", 4) != 0) {
        set_err(err, err_cap, "not an IM*H container");
        return -1;
    }
    uint32_t hver  = get_u32(buf + 0x04);
    uint32_t hsize = get_u32(buf + 0x10);
    uint32_t ssize = get_u32(buf + 0x14);
    uint32_t psize = get_u32(buf + 0x18);
    if (hver != 2u || hsize < 0xe0u || ssize != RSA_SIG_SIZE ||
        (size_t)hsize + ssize + psize > len) {
        set_err(err, err_cap, "unexpected IM*H v2 header geometry");
        return -1;
    }
    const uint32_t off = (uint32_t)TG_PATCH_CP_POLICY_OFF;
    if ((size_t)off + 4u > psize) {
        set_err(err, err_cap, "cp.img payload too small for get_policy patch site");
        return -1;
    }

    uint8_t *payload = buf + hsize + ssize;
    uint32_t xor_word = (uint32_t)TG_PATCH_CP_BASE_XOR ^ (uint32_t)policy;
    uint32_t cur_word = get_u32(payload + off);
    put_u32(payload + off, cur_word ^ xor_word);

    uint32_t delta = (uint32_t)TG_PATCH_CP_BASE_WORDSUM_DELTA + (uint32_t)policy;
    uint32_t plain_cksum = get_u32(buf + 0x98);
    put_u32(buf + 0x98, plain_cksum + delta);
    o4_sha256(payload, psize, buf + 0xa0);
    put_u32(buf + 0x6c, 0);
    uint32_t encr = (uint32_t)(0u - (o4_wordsum(buf, hsize) + o4_wordsum(payload, psize)));
    put_u32(buf + 0x6c, encr);
    return 0;
}

int o4_patch_cp_container(uint8_t *buf, size_t len, int policy, char *err, size_t err_cap) {
    uint8_t digest[32];
    char hex[65];
    o4_sha256(buf, len, digest);
    o4_hex(digest, 32, hex);
    if (strcmp(hex, TG_AU_CP_SHA256) != 0) {
        if (err && err_cap)
            snprintf(err, err_cap, "stock cp.img sha256 %s != expected %s", hex, TG_AU_CP_SHA256);
        return -1;
    }
    return o4_patch_cp_container_unchecked(buf, len, policy, err, err_cap);
}

/* ---- fastboot batch & dji.json rewrite ------------------------------------- */

int o4_build_fastboot_batch(const char *run_dir, char *out, size_t cap) {
    int n = snprintf(out, cap,
        "{\n"
        " \"version\": 1,\n"
        " \"fastboot\": [\n"
        "  {\"gpt\": \"modem-sparrow-dsp\", \"image\": \"%s/door_patch5.img\"},\n"
        "  {\"gpt\": \"modem-pub_key\", \"image\": \"%s/bootarea.img\"},\n"
        "  {\"gpt\": \"modem-sparrow-dsp\", \"image\": \"%s/door_flip616.img\"},\n"
        "  {\"gpt\": \"modem-sparrow-scp\", \"image\": \"%s/scp.img\"},\n"
        "  {\"gpt\": \"modem-sparrow-info\", \"image\": \"%s/share_info.bin\"},\n"
        "  {\"gpt\": \"modem-sparrow-amt\", \"image\": \"%s/amt.bin\"},\n"
        "  {\"gpt\": \"modem-sparrow-pwr\", \"image\": \"%s/pwr.bin\"},\n"
        "  {\"gpt\": \"modem-sparrow-cpnvram\", \"image\": \"%s/cp_nvram.bin\"},\n"
        "  {\"gpt\": \"modem-sparrow-rfnvram\", \"image\": \"%s/rf_nvram.bin\"},\n"
        "  {\"gpt\": \"modem-sparrow-ipc\", \"image\": \"%s/ipc.bin\"},\n"
        "  {\"gpt\": \"modem-sparrow-dsp\", \"image\": \"%s/dsp.img\"},\n"
        "  {\"gpt\": \"modem-sparrow-l1c\", \"image\": \"%s/l1c.img\"},\n"
        "  {\"gpt\": \"modem-sparrow-cp\", \"image\": \"%s/cp_mem.img\"},\n"
        "  {\"gpt\": \"modem-sparrow-ap\", \"image\": \"%s/ap.img\"}\n"
        " ]\n"
        "}\n",
        run_dir, TG_AU_FW_DIR, run_dir,
        TG_AU_FW_DIR, TG_AU_NVRAM_DIR, TG_AU_NVRAM_DIR, TG_AU_FW_DIR,
        TG_AU_NVRAM_DIR, TG_AU_NVRAM_DIR, TG_AU_FW_DIR, TG_AU_FW_DIR,
        TG_AU_FW_DIR, run_dir, TG_AU_FW_DIR);
    return (n > 0 && (size_t)n < cap) ? n : -1;
}

int o4_rewrite_dji_json(const char *stock_json, const char *fastboot_path, char *out, size_t cap) {
    const char *sec = strstr(stock_json, "\"sdrs_agent_service\"");
    if (!sec) return -1;
    const char *bootctrl = strstr(sec, "\"bootctrl\"");
    if (!bootctrl) return -1;
    const char *img = strstr(bootctrl, "\"image\"");
    if (!img) return -1;
    const char *brace = strchr(img, '{');
    if (!brace) return -1;

    int depth = 0, in_str = 0;
    const char *end_img = NULL;
    for (const char *p = brace; *p; p++) {
        if (*p == '\\' && in_str && p[1]) { p++; continue; }
        if (*p == '"') { in_str = !in_str; continue; }
        if (in_str) continue;
        if (*p == '{') depth++;
        else if (*p == '}' && --depth == 0) { end_img = p; break; }
    }
    if (!end_img) return -1;

    const char *ff = strstr(brace, "\"fastboot_file\"");
    if (ff && ff < end_img) {
        const char *colon = strchr(ff + 15, ':');
        if (!colon || colon >= end_img) return -1;
        const char *q1 = strchr(colon + 1, '"');
        if (!q1 || q1 >= end_img) return -1;
        const char *q2 = q1 + 1;
        while (q2 < end_img && *q2 != '"') {
            if (*q2 == '\\' && q2 + 1 < end_img) q2++;
            q2++;
        }
        if (q2 >= end_img || *q2 != '"') return -1;
        size_t pre = (size_t)(q1 + 1 - stock_json);
        size_t flen = strlen(fastboot_path);
        size_t post = strlen(q2);
        if (pre + flen + post + 1 > cap) return -1;
        memcpy(out, stock_json, pre);
        memcpy(out + pre, fastboot_path, flen);
        memcpy(out + pre + flen, q2, post + 1);
        return (int)(pre + flen + post);
    }

    size_t pre = (size_t)(brace + 1 - stock_json);
    const char *rest = brace + 1;
    while (*rest == ' ' || *rest == '\t' || *rest == '\r' || *rest == '\n') rest++;
    int has_fields = (*rest != '}');
    char ins[512];
    int ilen = snprintf(ins, sizeof ins, "\n\"fastboot_file\": \"%s\"%s",
                        fastboot_path, has_fields ? "," : "");
    if (ilen < 0 || (size_t)ilen >= sizeof ins) return -1;
    size_t post = strlen(brace + 1);
    if (pre + (size_t)ilen + post + 1 > cap) return -1;
    memcpy(out, stock_json, pre);
    memcpy(out + pre, ins, (size_t)ilen);
    memcpy(out + pre + (size_t)ilen, brace + 1, post + 1);
    return (int)(pre + (size_t)ilen + post);
}
