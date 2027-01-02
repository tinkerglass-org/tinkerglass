// SPDX-License-Identifier: AGPL-3.0-or-later
#ifdef __APPLE__
#define TG_G2_TEST_INPUT
struct input_event { int type, code, value; };
enum { EV_ABS = 3, EV_SYN = 0, SYN_DROPPED = 3, SYN_REPORT = 0,
       ABS_MT_SLOT = 47, ABS_MT_POSITION_X = 53, ABS_MT_POSITION_Y = 54, ABS_MT_TRACKING_ID = 57 };
#endif
