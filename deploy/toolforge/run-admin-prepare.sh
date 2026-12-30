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
export WIKI_ECON_ARTICLE_TOPICS_DIR="${WIKI_ECON_ARTICLE_TOPICS_DIR:-$data_dir/article-topics/2024-07}"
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

# Ready-candidate discovery validates the previously published candidate while
# preparation uses this isolated data root. Preserve the exact retention
# authorization there so Rust can validate its source-plan and ready hashes.
source_retention_root="$data_dir/retention"
source_retention_wiki="$source_retention_root/$wiki"
source_retention="$source_retention_wiki/$snapshot.json"
stage_retention_root="$stage_data/retention"
stage_retention_wiki="$stage_retention_root/$wiki"
stage_retention="$stage_retention_wiki/$snapshot.json"

for path in \
  "$source_retention_root" "$source_retention_wiki" "$source_retention" \
  "$stage_retention_root" "$stage_retention_wiki" "$stage_retention"; do
  if [ -L "$path" ]; then
    echo "Refusing to stage a symlinked retention receipt path: $path" >&2
    exit 1
  fi
done

if [ -e "$source_retention" ]; then
  if [ ! -f "$source_retention" ]; then
    echo "Production retention receipt is not a regular file: $source_retention" >&2
    exit 1
  fi
  mkdir -p -- "$stage_retention_wiki"
  if [ -L "$stage_retention_root" ] || [ -L "$stage_retention_wiki" ] || [ ! -d "$stage_retention_wiki" ]; then
    echo "Admin candidate retention path is not a regular directory" >&2
    exit 1
  fi
  if [ -e "$stage_retention" ]; then
    if [ ! -f "$stage_retention" ] || ! cmp -s "$source_retention" "$stage_retention"; then
      echo "Refusing to overwrite an inconsistent staged retention receipt" >&2
      exit 1
    fi
  else
    stage_retention_temp="$(mktemp "$stage_retention_wiki/.${snapshot}.receipt.XXXXXX")"
    if ! cp "$source_retention" "$stage_retention_temp"; then
      rm -f -- "$stage_retention_temp"
      echo "Failed to copy the production retention receipt into the candidate data root" >&2
      exit 1
    fi
    if ! cmp -s "$source_retention" "$stage_retention_temp"; then
      rm -f -- "$stage_retention_temp"
      echo "Staged retention receipt did not match the production receipt" >&2
      exit 1
    fi
    mv -- "$stage_retention_temp" "$stage_retention"
  fi
elif [ -e "$stage_retention" ]; then
  echo "Refusing to use a staged retention receipt without its production source" >&2
  exit 1
fi

# The profile sizes the work from earlier runs, which the isolated root does not
# know. The receipts name it, so publication only accepts the production profile.
source_profile="$data_dir/snapshots/$wiki/$snapshot/workload-profile.json"
stage_profile="$stage_data/snapshots/$wiki/$snapshot/workload-profile.json"
if [ -L "$source_profile" ] || [ -L "$stage_profile" ]; then
  echo "Refusing to stage a symlinked workload profile" >&2
  exit 1
fi
if [ -f "$source_profile" ]; then
  mkdir -p -- "${stage_profile%/*}"
  cp -- "$source_profile" "$stage_profile.tmp"
  mv -- "$stage_profile.tmp" "$stage_profile"
fi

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
