/*
 * Host test driver for core.modem's IM*H door builder, cp.img CTR-bitflip patcher, profile
 * mapping and dji.json rewriter.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../imah_patch.c"

static uint32_t rd32(const uint8_t *p) { return get_u32(p); }
static uint64_t rd64(const uint8_t *p) {
    return (uint64_t)rd32(p) | ((uint64_t)rd32(p + 4) << 32);
}

static int verify_door(const uint8_t *img, int n, int expected_ops) {
    if (n != (int)O4_DOOR_IMAGE_SIZE) return -1;
    if (memcmp(img, "IM*H", 4) != 0) return -2;
    uint32_t hver = rd32(img + 0x04);
    uint32_t total = rd32(img + 0x08);
    uint32_t flags = rd32(img + 0x0c);
    uint32_t hsize = rd32(img + 0x10);
    uint32_t ssize = rd32(img + 0x14);
    uint32_t psize = rd32(img + 0x18);
    uint32_t nchunks = rd32(img + 0x9c);
    if (hver != 2 || total != O4_DOOR_IMAGE_SIZE || flags != (uint32_t)TG_DOOR_IMAH_FLAGS) return -3;
    if (hsize != 0x4c0u || ssize != 0x180u || psize != 0x400u || nchunks != 32u) return -4;

    const uint8_t *payload = img + hsize + ssize;
    uint8_t digest[32];
    o4_sha256(payload, psize, digest);
    if (memcmp(digest, img + 0xa0, 32) != 0) return -5;
    if ((o4_wordsum(img, hsize) + o4_wordsum(payload, psize)) != 0u) return -6;

    uint32_t calc_plain = 0;
    for (int i = 0; i < expected_ops; i++) {
        const uint8_t *meta = img + 0xc0u + (size_t)i * 0x20u;
        if (memcmp(meta, "BLLK", 4) != 0) return -7;
        uint32_t off = rd32(meta + 4);
        uint32_t csz = rd32(meta + 8);
        calc_plain += o4_wordsum(payload + off, csz);
    }
    if (calc_plain != rd32(img + 0x98)) return -8;

    uint32_t payload_start = hsize + ssize;
    uint32_t base = (uint32_t)TG_DOOR_PROBE_BASE;
    uint32_t scratch = base + 8u;
    for (uint32_t i = (uint32_t)expected_ops; i < nchunks; i++) {
        const uint8_t *meta = img + 0xc0u + i * 0x20u;
        uint32_t off = rd32(meta + 4);
        uint32_t csz = rd32(meta + 8);
        uint64_t addr = rd64(meta + 16);
        if (csz != 1u || addr != (uint64_t)scratch) return -9;
        if ((uint32_t)(base + payload_start + off) != scratch) return -10;
    }
    return 0;
}

int main(void) {
    if (o4_profile_to_policy("stock") != -1 ||
        o4_profile_to_policy("standard") != 0 ||
        o4_profile_to_policy("long_range") != 1 ||
        o4_profile_to_policy("adaptive") != 3 ||
        o4_profile_to_policy("mode4") != -2 ||
        o4_profile_to_policy("") != -2 ||
        strcmp(o4_policy_to_name(1), "long_range") != 0) {
        return 1;
    }

    uint8_t dig[32];
    char hex[65];
    o4_sha256((const uint8_t *)"abc", 3, dig);
    o4_hex(dig, 32, hex);
    if (strcmp(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") != 0) return 2;
    const uint8_t ws_in[6] = { 0x01, 0x02, 0x03, 0x04, 0x0e, 0x48 };
    if (o4_wordsum(ws_in, 2) != 0u || o4_wordsum(ws_in, 6) != 0x04030201u) return 3;

    uint8_t door[O4_DOOR_IMAGE_SIZE];
    if (verify_door(door, o4_build_door_patch5(door, sizeof door), 3) != 0) return 4;
    if (verify_door(door, o4_build_door_flip616(door, sizeof door), 1) != 0) return 5;

    const uint32_t hsize = 0xe0u, ssize = 0x180u, psize = 0x62000u;
    size_t clen = hsize + ssize + psize;
    uint8_t *img = (uint8_t *)calloc(1, clen);
    if (!img) return 6;
    const int policies[3] = { 0, 1, 3 };
    for (int p = 0; p < 3; p++) {
        int pol = policies[p];
        memset(img, 0, clen);
        memcpy(img, "IM*H", 4);
        put_u32(img + 0x04, 2);
        put_u32(img + 0x10, hsize);
        put_u32(img + 0x14, ssize);
        put_u32(img + 0x18, psize);
        put_u32(img + 0x98, 0x12345678u);
        uint8_t *pay = img + hsize + ssize;
        for (size_t i = 0; i < psize; i++) pay[i] = (uint8_t)((i * 131u) ^ 0x5au);
        uint32_t orig_w = rd32(pay + TG_PATCH_CP_POLICY_OFF);

        char err[256] = {0};
        if (o4_patch_cp_container(img, clen, pol, err, sizeof err) == 0) { free(img); return 7; }
        if (o4_patch_cp_container_unchecked(img, clen, 2, err, sizeof err) == 0) { free(img); return 8; }
        if (o4_patch_cp_container_unchecked(img, clen, pol, err, sizeof err) != 0) { free(img); return 9; }

        if ((rd32(pay + TG_PATCH_CP_POLICY_OFF) ^ orig_w) != ((uint32_t)TG_PATCH_CP_BASE_XOR ^ (uint32_t)pol)) {
            free(img); return 10;
        }
        if (rd32(img + 0x98) != (uint32_t)(0x12345678u + (uint32_t)TG_PATCH_CP_BASE_WORDSUM_DELTA + (uint32_t)pol)) {
            free(img); return 11;
        }
        o4_sha256(pay, psize, dig);
        if (memcmp(dig, img + 0xa0, 32) != 0) { free(img); return 12; }
        if ((o4_wordsum(img, hsize) + o4_wordsum(pay, psize)) != 0u) { free(img); return 13; }
    }
    free(img);

    char fb[4096];
    if (o4_build_fastboot_batch("/data/tinkerglass/run/modem", fb, sizeof fb) <= 0 ||
        !strstr(fb, "/data/tinkerglass/run/modem/door_patch5.img") ||
        !strstr(fb, "/data/tinkerglass/run/modem/door_flip616.img") ||
        !strstr(fb, "/data/tinkerglass/run/modem/cp_mem.img") ||
        !strstr(fb, "/vendor/modem_firmware/sparrow2/ap.img")) {
        return 14;
    }

    const char *sample_replace =
        "{\"sdrs_agent_service\":{\"configuration\":{\"bootctrl\":{\"image\":"
        "{\"fastboot_file\":\"/old/path.json\",\"foo\":1}}}}}";
    char out[1024];
    if (o4_rewrite_dji_json(sample_replace, "/run/fb.json", out, sizeof out) <= 0 ||
        !strstr(out, "\"fastboot_file\":\"/run/fb.json\"") || strstr(out, "/old/path.json")) {
        return 15;
    }
    const char *sample_insert =
        "{\"sdrs_agent_service\":{\"configuration\":{\"bootctrl\":{\"image\":{\"foo\":1}}}}}";
    if (o4_rewrite_dji_json(sample_insert, "/run/fb.json", out, sizeof out) <= 0 ||
        !strstr(out, "\"fastboot_file\": \"/run/fb.json\",") || !strstr(out, "\"foo\":1")) {
        return 16;
    }

    puts("ok");
    return 0;
}
