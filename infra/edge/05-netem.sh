#!/bin/sh
# Phase 15: makes the origin "far away". Every packet this container sends TO THE ORIGIN waits ORIGIN_RTT_MS, so each
# round trip to the origin takes that much longer (one direction carrying the whole delay = the same round trip).
# Packets to shoppers are not delayed: the shopper is "next to" this box. Needs cap_add NET_ADMIN.
set -eu
RTT="${ORIGIN_RTT_MS:-0}"
if [ "$RTT" -gt 0 ]; then
  : "${ORIGIN_IP:?set ORIGIN_IP}"
  dev=$(ip -o -4 route get "$ORIGIN_IP" | sed -n 's/.* dev \([^ ]*\).*/\1/p')
  tc qdisc del dev "$dev" root 2>/dev/null || true
  # Three bands, everything in band 1 by default; only packets to the origin are sent to band 3, which has the delay.
  tc qdisc add dev "$dev" root handle 1: prio bands 3 priomap 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
  tc qdisc add dev "$dev" parent 1:3 handle 30: netem delay "${RTT}ms" limit 100000
  tc filter add dev "$dev" protocol ip parent 1:0 prio 1 u32 match ip dst "$ORIGIN_IP"/32 flowid 1:3
  echo "netem: +${RTT} ms round trip to the origin ${ORIGIN_IP} (via ${dev})"
fi
