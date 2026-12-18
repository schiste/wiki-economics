#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: run-admin-prepare.sh WIKI --snapshot YYYY-MM" >&2
  exit 2
fi

wiki=$1
shift
snapshot="${WIKI_ECON_PREPARE_SNAPSHOT:-}"
rebuild=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --snapshot)
      if [ "$#" -lt 2 ]; then
        echo "Snapshot flag requires a value" >&2
        exit 2
      fi
      snapshot=$2
      shift 2
      ;;
    --rebuild)
      rebuild=1
      shift
      ;;
    *)
      echo "Unknown admin preparation option: $1" >&2
      exit 2
      ;;
  esac
done

case "$wiki" in
  *[!a-z0-9_]*|'') echo "Unsafe wiki identifier: $wiki" >&2; exit 2 ;;
esac
if [[ ! "$snapshot" =~ ^[0-9]{4}-(0[1-9]|1[0-2])$ ]]; then
  echo "Admin preparation requires an exact YYYY-MM snapshot" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
: "${WIKI_ECON_BIN:?Admin preparation requires WIKI_ECON_BIN}"
: "${WIKI_ECON_DATA_DIR:?Admin preparation requires WIKI_ECON_DATA_DIR}"
: "${WIKI_ECON_OUTPUT_DIR:?Admin preparation requires WIKI_ECON_OUTPUT_DIR}"
: "${WIKI_ECON_RUN_ID:?Admin preparation requires WIKI_ECON_RUN_ID}"
case "$WIKI_ECON_RUN_ID" in
  *[!A-Za-z0-9._-]*|'') echo "Unsafe admin run ID" >&2; exit 2 ;;
esac

data_dir=$WIKI_ECON_DATA_DIR
output_dir=$WIKI_ECON_OUTPUT_DIR
export WIKI_ECON_PREPARE_SNAPSHOT="$snapshot"
if [ "$rebuild" -eq 1 ]; then
  export WIKI_ECON_PREPARE_REBUILD=1
else
  unset WIKI_ECON_PREPARE_REBUILD
fi

if [ "${WIKI_ECON_PREPARE_LOCK_HELD:-0}" != "1" ]; then
  if [ "$rebuild" -eq 1 ]; then
    exec "$ROOT/deploy/toolforge/run-with-lock.sh" \
      "$output_dir/_prepare-locks/$wiki.lock" \
      "prepare:$wiki" \
      "${WIKI_ECON_PREPARE_LOCK_STALE_SECS:-86400}" \
      env WIKI_ECON_PREPARE_LOCK_HELD=1 \
      "$ROOT/deploy/toolforge/run-admin-prepare.sh" \
      "$wiki" --snapshot "$snapshot" --rebuild
  fi
  exec "$ROOT/deploy/toolforge/run-with-lock.sh" \
    "$output_dir/_prepare-locks/$wiki.lock" \
    "prepare:$wiki" \
    "${WIKI_ECON_PREPARE_LOCK_STALE_SECS:-86400}" \
    env WIKI_ECON_PREPARE_LOCK_HELD=1 \
    "$ROOT/deploy/toolforge/run-admin-prepare.sh" \
    "$wiki" --snapshot "$snapshot"
fi

source_status="$("$WIKI_ECON_BIN" \
  --data-dir "$data_dir" \
  --output-dir "$output_dir" \
  snapshot-generation-status "$wiki" \
  --version "$snapshot")"
case "$source_status" in
  not-selected|selected-valid)
    "$ROOT/deploy/toolforge/run-prepare-wiki.sh" "$wiki"
    stage_data="$data_dir/.admin-candidate-data/$wiki/$snapshot"
    if [ -e "$stage_data" ]; then
      if [ -L "$data_dir" ] || [ -L "$data_dir/.admin-candidate-data" ] || \
         [ -L "$data_dir/.admin-candidate-data/$wiki" ] || \
         [ -L "$stage_data" ] || [ ! -d "$stage_data" ]; then
        echo "Refusing to remove an unsafe admin candidate data path" >&2
        exit 1
      fi
      rm -rf -- "$stage_data"
    fi
    exit 0
    ;;
  selected-incomplete)
    ;;
  *)
    echo "Unexpected snapshot generation status: $source_status" >&2
    exit 1
    ;;
esac

stage_root="$data_dir/.admin-candidate-data"
wiki_root="$stage_root/$wiki"
stage_data="$wiki_root/$snapshot"
if [ -L "$data_dir" ] || [ -L "$stage_root" ] || [ -L "$wiki_root" ] || [ -L "$stage_data" ]; then
  echo "Admin candidate data path contains a symlink" >&2
  exit 1
fi
mkdir -p "$stage_data"
if [ ! -d "$stage_data" ] || [ -L "$stage_data" ]; then
  echo "Admin candidate data path is not a regular directory" >&2
  exit 1
fi

"$WIKI_ECON_BIN" \
  --data-dir "$data_dir" \
  --output-dir "$output_dir" \
  stage-retained-snapshot-sources "$wiki" \
  --version "$snapshot" \
  --target-data-dir "$stage_data"

export WIKI_ECON_DATA_DIR="$stage_data"
"$ROOT/deploy/toolforge/run-prepare-wiki.sh" "$wiki"

"$WIKI_ECON_BIN" \
  --data-dir "$stage_data" \
  --output-dir "$output_dir" \
  materialize-snapshot-generation "$wiki" \
  --version "$snapshot" \
  --target-data-dir "$data_dir"

if [ "$stage_data" != "$data_dir/.admin-candidate-data/$wiki/$snapshot" ]; then
  echo "Refusing to remove an unexpected admin candidate data path" >&2
  exit 1
fi
rm -rf -- "$stage_data"
echo "Validated and materialized staged source generation for $wiki $snapshot"
