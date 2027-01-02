/* trim — PLL clock trim for panel timing (stub for platforms where PANEL_MANAGED=0). */
#ifndef ANALOG_TRIM_H
#define ANALOG_TRIM_H

#include "../../../device/sdk/tg_contract.h"

#if TG_PANEL_MANAGED
int  trim_open(void);
void trim_close(void);
void trim_base(int ppm);
void trim_set(int ppm);
void trim_own(void);
int  trim_back(void);
#else
static inline int  trim_open(void)      { return -1; }
static inline void trim_close(void)     {}
static inline void trim_base(int ppm)   { (void)ppm; }
static inline void trim_set(int ppm)    { (void)ppm; }
static inline void trim_own(void)       {}
static inline int  trim_back(void)      { return 0; }
#endif

#endif
