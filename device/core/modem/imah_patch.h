/*
 * imah_patch.h — keyless IM*H v2 door builder and CTR-bitflip cp.img patcher for O4 Air Unit.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef O4_IMAH_PATCH_H
#define O4_IMAH_PATCH_H

#include <stddef.h>
#include <stdint.h>

#define O4_DOOR_IMAGE_SIZE 0x0a40u /* 0x4c0 hdr + 0x180 sig + 0x400 payload (32 * 32 B) */

/* Link profile values: -1 = stock (unpatched), 0 = standard, 1 = long_range, 3 = adaptive.
 * Policy 2 (fixed Mode 4 from 0 m) cannot complete link handshake and is never accepted. */
int o4_profile_to_policy(const char *name);
const char *o4_policy_to_name(int policy);

/* Standard SHA-256 (FIPS 180-4). */
void o4_sha256(const uint8_t *data, size_t len, uint8_t out[32]);
void o4_hex(const uint8_t *data, size_t len, char *out);

/* Little-endian 32-bit word sum over complete 4-byte words (matches LK's len >> 2 loop). */
uint32_t o4_wordsum(const uint8_t *data, size_t len);

/* Build the two constant mode-2 LK door images (32-chunk keyless IM*H v2, 0xa40 bytes each).
 * Returns written byte count (O4_DOOR_IMAGE_SIZE) or -1 if cap is too small. */
int o4_build_door_patch5(uint8_t *out, size_t cap);
int o4_build_door_flip616(uint8_t *out, size_t cap);

/* Verify stock cp.img SHA-256, apply the 4-byte CTR-bitflip for `policy` (0, 1, or 3), and
 * recompute plain_cksum, payload SHA-256 and encr_cksum in place. Returns 0 on success. */
int o4_patch_cp_container(uint8_t *buf, size_t len, int policy, char *err, size_t err_cap);

/* Same patcher without the stock-image SHA-256 gate (used by host unit tests on synthetic IM*H). */
int o4_patch_cp_container_unchecked(uint8_t *buf, size_t len, int policy, char *err, size_t err_cap);

/* Build the fastboot batch JSON referencing run_dir/{door_patch5,door_flip616,cp_mem}.img. */
int o4_build_fastboot_batch(const char *run_dir, char *out, size_t cap);

/* Rewrite fastboot_file inside stock /system/etc/dji.json to point at fastboot_path. */
int o4_rewrite_dji_json(const char *stock_json, const char *fastboot_path, char *out, size_t cap);

#endif /* O4_IMAH_PATCH_H */
