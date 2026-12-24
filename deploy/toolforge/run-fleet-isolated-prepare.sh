#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: run-fleet-isolated-prepare.sh WIKI [--snapshot YYYY-MM] [--rebuild]" >&2
  exit 2
fi
wiki=$1
shift
rebuild=${WIKI_ECON_PREPARE_REBUILD:-0}
case "$rebuild" in
  0|1) ;;
  *) echo "Invalid isolated rebuild marker" >&2; exit 2 ;;
esac
selected_snapshot="${WIKI_ECON_PREPARE_SNAPSHOT:-}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --snapshot)
      if [ "$#" -lt 2 ]; then
        echo "Isolated preparation snapshot flag requires a value" >&2
        exit 2
      fi
      selected_snapshot=$2
      shift 2
      ;;
    --rebuild)
      rebuild=1
      shift
      ;;
    *)
      echo "Unknown isolated preparation option: $1" >&2
      exit 2
      ;;
  esac
done
case "$wiki" in
  *[!a-z0-9_]*|'') echo "Unsafe wiki identifier: $wiki" >&2; exit 2 ;;
esac
if [ "$wiki" != "enwiki" ]; then
  echo "No isolated pipeline profile is configured for $wiki" >&2
  exit 2
fi
if [[ ! "$selected_snapshot" =~ ^[0-9]{4}-[0-9]{2}$ ]]; then
  echo "The isolated fleet task must provide its pinned snapshot" >&2
  exit 2
fi
export WIKI_ECON_PREPARE_SNAPSHOT="$selected_snapshot"
if [ "${WIKI_ECON_CAPACITY_ADMITTED:-0}" != "1" ]; then
  echo "The isolated pipeline must run under the capacity-admitted worker" >&2
  exit 75
fi

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export WIKI_ECON_REQUESTED_CPU_CORES=4
export WIKI_ECON_THREAD_LIMIT=4
export RAYON_NUM_THREADS=4
export POLARS_MAX_THREADS=4
export WIKI_ECON_SOURCE_WORKERS=4
export WIKI_ECON_WEEKLY_WORKERS=4
export WIKI_ECON_FETCH_MAX_PARALLELISM=2
export WIKI_ECON_MAX_ACTIVE_PARQUET_WRITERS=8
export WIKI_ECON_WEEKLY_PRIMARY_BUCKET_COUNT=64
export WIKI_ECON_WEEKLY_SECONDARY_BUCKET_COUNT=32
export WIKI_ECON_PERSISTENT_STORAGE_RESERVE_BYTES=268435456000
# Hand large freed blocks back to the system at once. Otherwise the memory kept
# from sorting the history adds to the calculations and passes the 6 GiB limit.
export MALLOC_MMAP_THRESHOLD_=1048576
export MALLOC_TRIM_THRESHOLD_=16777216
export MALLOC_ARENA_MAX=4
if [ "$rebuild" -eq 1 ]; then
  export WIKI_ECON_PREPARE_REBUILD=1
else
  unset WIKI_ECON_PREPARE_REBUILD
fi
# Route pinned admin work through the recovery wrapper. It keeps selected
# generations immutable and stages a retained source generation before the
# production pointer can be touched.
admin_args=(--snapshot "$selected_snapshot")
if [ "$rebuild" -eq 1 ]; then
  admin_args+=(--rebuild)
fi
exec "$ROOT/deploy/toolforge/run-admin-prepare.sh" "$wiki" "${admin_args[@]}"
