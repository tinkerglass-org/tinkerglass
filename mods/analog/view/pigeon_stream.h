// SPDX-License-Identifier: AGPL-3.0-or-later
/* The Goggles 2 (Pigeon) sample stream, the parts that need no hardware (test/pigeon_test.c).
 *
 * The Pigeon die sends the discriminator's output, not phases: one signed byte a sample, the step of the carrier's phase since
 * the sample before, 127 for half a turn, at 15.36 MS/s, with no framing at all (LAP87/OpenDJI, MIT: sdr/pigeon_iq_tx.c,
 * sdr/pigeon_sdr_daemon.c). The decoder takes phases in 1/256 turn and takes their difference itself (fm_cvbs_process_phase8),
 * so the steps are summed up here: its difference is then the die's byte again, exactly. The die's unit is 127 to half a turn
 * against 128, 0.8 %, which the decoder's level tracking absorbs. */
#ifndef ANALOG_PIGEON_STREAM_H
#define ANALOG_PIGEON_STREAM_H
#include <stdint.h>
#if defined(__aarch64__) && defined(TG_PIGEON_PHASE_NEON)
#include <arm_neon.h>
#endif

#define PIGEON_RATE   15360000u
#define PIGEON_STAGE TG_PATH_PIGEON_STAGE

/* OpenDJI's Band 4 table. Zero is never a valid request. */
static inline int pigeon_nf(int mhz) {
    return mhz >= 5470 && mhz <= 5969 ? 2284 + (mhz - 5470) : 0;
}

/* n steps to phases; `at` is the phase before the first. The last phase, for the next call. */
static inline uint8_t pigeon_phase(uint8_t at, const int8_t *step, uint8_t *ph, unsigned n)
{
#if defined(__aarch64__) && defined(TG_PIGEON_PHASE_NEON)
    const uint8x16_t zero = vdupq_n_u8(0);
    uint8x16_t carry = vdupq_n_u8(at);
    while (n >= 16) {
        uint8x16_t x = vld1q_u8((const uint8_t *)step);
        x = vaddq_u8(x, vextq_u8(zero, x, 15));
        x = vaddq_u8(x, vextq_u8(zero, x, 14));
        x = vaddq_u8(x, vextq_u8(zero, x, 12));
        x = vaddq_u8(x, vextq_u8(zero, x, 8));
        x = vaddq_u8(x, carry);
        vst1q_u8(ph, x);
        carry = vdupq_laneq_u8(x,15);
        n -= 16; step += 16; ph += 16;
    }
    at = vgetq_lane_u8(carry,0);
    for (unsigned i=0; i<n; i++) ph[i] = at = (uint8_t)(at + step[i]);
    return at;
#else
    for (unsigned i = 0; i < n; i++) ph[i] = at = (uint8_t)(at + (uint8_t)step[i]);
    return at;
#endif
}

/* FM-S8 has no sequence numbers. 15.36 MS/s describes the waveform, while
 * even a healthy paced sender may deliver only 4 MB/s in bursts. Record
 * idle time as telemetry. Only known discards advance the decoder over a
 * gap. The reader handles USB errors and silence separately. */
typedef struct {
    uint64_t last_us, max_idle_us;
    uint32_t carry;
} pigeon_clock_t;

static inline uint32_t pigeon_account(pigeon_clock_t *c, uint64_t now_us, unsigned n, int discard)
{
    if (c->last_us && now_us > c->last_us && now_us - c->last_us > c->max_idle_us)
        c->max_idle_us = now_us - c->last_us;
    c->last_us = now_us;
    if (discard) {
        c->carry = n > UINT32_MAX - c->carry ? UINT32_MAX : c->carry + n;
        return 0;
    }
    const uint32_t lost = c->carry;
    c->carry = 0;
    return lost;
}

#endif
