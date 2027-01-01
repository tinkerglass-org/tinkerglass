#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Read one signed FM stream on stdin. Optional --nv12 writes scaled fields.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -f "$work/check"; rmdir "$work"' EXIT
cd "$(dirname "$0")/.."
cc -O3 -std=gnu11 -ffp-contract=off -DTG_RECEIVER_LAYOUT=2 test/g2_weak_replay.c \
   pigeon/{weak,receiver}.c view/picture.c -lm -lpthread -o "$work/check"
"$work/check" "$@"
