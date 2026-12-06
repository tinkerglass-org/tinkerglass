// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_SCREENCAST_NET_H
#define TG_SCREENCAST_NET_H

#include <stddef.h>

/* ip: the dotted address to listen on, so other interfaces do not reach the stream; NULL: all */
int net_listen(const char *ip, int port, char *err, size_t n);
int net_accept(int ls);
/* on all addresses: a directed broadcast reaches only a socket bound to the wildcard */
int net_discovery_open(int udp_port, char *err, size_t n);
/* answers the requests waiting on fd that arrived on interface ifindex (0: any); the number of well-formed
 * requests from there */
int net_discovery_handle(int fd, int tcp_port, unsigned ifindex);

#endif
