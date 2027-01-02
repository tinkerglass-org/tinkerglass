#ifndef TG_CAPTURE_H
#define TG_CAPTURE_H

enum { CAPTURE_OK, CAPTURE_CHANGED, CAPTURE_LATER, CAPTURE_UNKNOWN };

int capture_full(int on);

#endif
