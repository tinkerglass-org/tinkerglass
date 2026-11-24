/*
 * The MCU's head-attitude switch and stream, as the IMU helper sees it. On the goggles this is
 * DJI's message bus (mcu_duss.c); host test builds (-DTG_HOST) use a fake MCU (mcu_fake.c).
 *
 * Only these three operations exist: nothing but the two fixed payloads of mcu_attitude() is
 * ever sent to imu:2.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef MCU_H
#define MCU_H

#include <stdint.h>

/* One Glass 0x15/0x32 payload as it arrived (any thread). */
typedef void (*mcu_packet_cb)(const uint8_t *data, uint32_t len);

/* Join the bus as test:7, the address the commands go out from. 0 ok. Keeps the caller's
 * SIGTERM/SIGINT/SIGHUP handlers (the framework installs its own). */
int mcu_open(void);
/* Hold test:3, where dji_media_server relays the stream, and receive 0x15/0x32 there.
 * -1: not available (DJI's own liveview holds it, or the bus refused): then nothing may be
 * started. */
int mcu_listen(mcu_packet_cb cb);
/* The fixed start {01 00 00 00 00} (on = 1) or stop {00 00 00 00 00}, with ACK.
 * 0 = acknowledged. Logs one "MCU attitude start|stop" line. */
int mcu_attitude(int on);

#endif
