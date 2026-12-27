#!/usr/bin/env bash
# Let a scheduled worker take the next language as soon as it finishes one,
# instead of waiting for the next scheduled start.
# Usage: run-fleet-chain.sh <small|medium_large|isolated> WORKER_ID
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
worker="${WIKI_ECON_FLEET_WORKER:-$ROOT/deploy/toolforge/run-fleet-worker.sh}"
cgroup="${WIKI_ECON_CGROUP_DIR:-/sys/fs/cgroup}"
chain_secs="${WIKI_ECON_FLEET_CHAIN_SECS:-3000}"
[[ "$chain_secs" =~ ^[0-9]+$ ]] || { echo "WIKI_ECON_FLEET_CHAIN_SECS must be a whole number" >&2; exit 2; }

handled="$(mktemp)"
trap 'rm -f -- "$handled"' EXIT

# Disk cache of earlier languages counts as used memory and can make the
# memory guard refuse the next one. Continue only in a nearly empty container.
has_room() {
  local current limit
  current="$(cat "$cgroup/memory.current" 2>/dev/null)" || return 1
  limit="$(cat "$cgroup/memory.max" 2>/dev/null)" || return 1
  [[ "$current" =~ ^[0-9]+$ && "$limit" =~ ^[0-9]+$ ]] || return 1
  [ "$((current * 5))" -lt "$limit" ]
}

while true; do
  : > "$handled"
  # A failed language ends the chain: the next scheduled start is a fresh one.
  WIKI_ECON_WORKER_HANDLED_FILE="$handled" "$worker" "$1" "$2" --once
  [ -s "$handled" ] || exit 0
  [ "$SECONDS" -lt "$chain_secs" ] || exit 0
  has_room || { echo "Not enough free memory for another language; the next start continues"; exit 0; }
done
