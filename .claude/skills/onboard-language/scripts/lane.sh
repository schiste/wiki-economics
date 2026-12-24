#!/usr/bin/env bash
# Runs on Toolforge. Tests hidden languages one after another with the
# project's own script and never publishes. Several lanes can share one list:
# each language is claimed once.
# Usage: lane.sh LANE SNAPSHOT WIKI [WIKI ...]
set -u
base=/data/project/wiki-economics/scratch/onboard
lane=$1 snapshot=$2
shift 2
mkdir -p "$base/claims"
# Match the --cpu 2 of the job; the project's script refuses more.
export WIKI_ECON_REQUESTED_CPU_CORES=2 WIKI_ECON_THREAD_LIMIT=2
export RAYON_NUM_THREADS=2 POLARS_MAX_THREADS=2
export WIKI_ECON_SOURCE_WORKERS=2 WIKI_ECON_SOURCE_WINDOW_SIZE=2
export WIKI_ECON_PREPARE_SNAPSHOT=$snapshot
for wiki in "$@"; do
  mkdir "$base/claims/$wiki" 2>/dev/null || continue
  started=$(date +%s)
  for _ in $(seq 40); do
    WIKI_ECON_RUN_ID="onboard-$wiki-$snapshot" \
      /workspace/deploy/toolforge/run-qualify-wiki.sh "$wiki" >>"$base/$lane.log" 2>&1
    code=$?
    # 75 means Toolforge has no room right now.
    [ "$code" = 75 ] || break
    sleep 60
  done
  # The peak is that of the whole lane so far, file cache included.
  echo "$(date -u +%FT%TZ) $wiki exit=$code seconds=$(($(date +%s) - started)) lane_peak=$(cat /sys/fs/cgroup/memory.peak)" \
    >>"$base/results"
done
