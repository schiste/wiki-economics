#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
  echo "Usage: run-fleet-worker.sh <small|medium_large|isolated> WORKER_ID [--once]" >&2
  exit 2
fi
resource_class=$1
worker_id=$2
once=0
if [ "${3:-}" = "--once" ]; then
  once=1
elif [ "$#" -eq 3 ]; then
  echo "Unknown fleet worker option: $3" >&2
  exit 2
fi
case "$resource_class" in small|medium_large|isolated) ;; *) echo "Unsupported fleet resource class: $resource_class" >&2; exit 2 ;; esac
case "$worker_id" in *[!A-Za-z0-9_-]*|'') echo "Unsafe worker ID: $worker_id" >&2; exit 2 ;; esac
cli_resource_class=$resource_class
if [ "$cli_resource_class" = medium_large ]; then
  cli_resource_class=medium-large
fi

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck disable=SC1091
. "$ROOT/scripts/lib/wiki_econ.sh"
wiki_econ_init_runtime
wiki_econ_ensure_local_dirs
: "${WIKI_ECON_BIN:?Toolforge fleet worker requires WIKI_ECON_BIN}"
if [ "${WIKI_ECON_CAPACITY_ADMITTED:-0}" != "1" ]; then
  exec node "$ROOT/deploy/toolforge/capacity-admission.cjs" \
    --resource-class "$resource_class" -- "$0" "$@"
fi
if [ "$resource_class" = small ]; then
  export WIKI_ECON_MEMORY_CEILING_BYTES="${WIKI_ECON_MEMORY_CEILING_BYTES:-2147483648}"
  export WIKI_ECON_MEMORY_RESERVE_BYTES="${WIKI_ECON_MEMORY_RESERVE_BYTES:-536870912}"
else
  export WIKI_ECON_MEMORY_CEILING_BYTES="${WIKI_ECON_MEMORY_CEILING_BYTES:-6442450944}"
  export WIKI_ECON_MEMORY_RESERVE_BYTES="${WIKI_ECON_MEMORY_RESERVE_BYTES:-1610612736}"
fi
if [ "$resource_class" = medium_large ]; then
  # jobs.yaml gives this class two processors: convert two source files at once.
  export RAYON_NUM_THREADS="${RAYON_NUM_THREADS:-2}"
  export POLARS_MAX_THREADS="${POLARS_MAX_THREADS:-2}"
  export WIKI_ECON_THREAD_LIMIT="${WIKI_ECON_THREAD_LIMIT:-2}"
  export WIKI_ECON_SOURCE_WORKERS="${WIKI_ECON_SOURCE_WORKERS:-2}"
fi

queue_dir="${WIKI_ECON_FLEET_QUEUE_DIR:-$WIKI_ECON_OUTPUT_DIR/_fleet}"
worker_root="$queue_dir/workers/$worker_id"
mkdir -p "$worker_root"
worker_instance_id="${WIKI_ECON_WORKER_INSTANCE_ID:-${HOSTNAME:-}}"
case "$worker_instance_id" in
  *[!A-Za-z0-9_.-]*|'')
    echo "Fleet worker requires a safe, non-empty pod instance identity" >&2
    exit 2
    ;;
esac
idle_secs="${WIKI_ECON_FLEET_IDLE_SECS:-60}"
heartbeat_secs="${WIKI_ECON_FLEET_HEARTBEAT_SECS:-60}"
lease_timeout_secs="${WIKI_ECON_FLEET_LEASE_TIMEOUT_SECS:-900}"
max_attempts="${WIKI_ECON_FLEET_MAX_ATTEMPTS:-3}"
upstream_retry_secs="${WIKI_ECON_UPSTREAM_RETRY_SECS:-21600}"
prepare_lock_stale_secs="${WIKI_ECON_PREPARE_LOCK_STALE_SECS:-$lease_timeout_secs}"
if [ -n "${WIKI_ECON_FLEET_PREPARE_WRAPPER:-}" ]; then
  prepare_wrapper="$WIKI_ECON_FLEET_PREPARE_WRAPPER"
elif [ "$resource_class" = isolated ]; then
  prepare_wrapper="$ROOT/deploy/toolforge/run-fleet-isolated-prepare.sh"
else
  prepare_wrapper="$ROOT/deploy/toolforge/run-prepare-wiki.sh"
fi
for value in "$idle_secs" "$heartbeat_secs" "$lease_timeout_secs" "$max_attempts" "$prepare_lock_stale_secs" "$upstream_retry_secs"; do
  [[ "$value" =~ ^[1-9][0-9]*$ ]] || { echo "Fleet timing and retry settings must be positive integers" >&2; exit 2; }
done
[ -x "$prepare_wrapper" ] || { echo "Fleet preparation wrapper is not executable: $prepare_wrapper" >&2; exit 2; }
export WIKI_ECON_PREPARE_LOCK_STALE_SECS="$prepare_lock_stale_secs"

# Only 6 GiB pods may publish. Snapshot the request list before selection so
# concurrent completions survive acknowledgement. The publisher owns the lock.
# Every publication covers all languages, so a busy worker only publishes when a
# request has waited two hours; an idle one publishes at once.
publish_requested() (
  local minimum_age=$1 status=0
  if [ "$resource_class" = small ]; then return 0; fi
  shopt -s nullglob
  requests=("$queue_dir"/notifications/publish/*.json)
  if [ "${#requests[@]}" -eq 0 ]; then return 0; fi
  if [ "$minimum_age" -gt 0 ] && [ -z "$(find "${requests[@]}" -mmin "+$minimum_age")" ]; then return 0; fi
  unset WIKI_ECON_RUN_ID WIKI_ECON_PREPARE_SNAPSHOT
  "${WIKI_ECON_FLEET_PUBLISH_WRAPPER:-$ROOT/deploy/toolforge/run-publish-ready.sh}" || status=$?
  if [ "$status" -eq 75 ]; then
    echo "Another publication is running; the requests wait for the next start"
    return 0
  fi
  [ "$status" -eq 0 ] || return "$status"
  rm -f -- "${requests[@]}"
)

ready_index_matches() {
  node - "$WIKI_ECON_OUTPUT_DIR/_ready-index/$1.json" "$1" "$2" <<'NODE'
const fs = require("node:fs");
const [file, wiki, snapshot] = process.argv.slice(2);
let ready;
try { ready = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(1); }
process.exit(ready?.schema_version === 2
  && ready?.wiki === wiki
  && ready?.newest_valid_ready?.snapshot === snapshot ? 0 : 1);
NODE
}

# Tell run-fleet-chain.sh that this start found work.
report_work() {
  if [ -n "${WIKI_ECON_WORKER_HANDLED_FILE:-}" ]; then echo handled >> "$WIKI_ECON_WORKER_HANDLED_FILE"; fi
}

# Admin requests use the same fixed resource class as the worker. The isolated
# class is capacity-admitted before this point and handles only lifecycle-pinned
# work; its candidate rebuild command also applies the isolated preparation profile.
set +e
node "${WIKI_ECON_ADMIN_DISPATCHER:-$ROOT/deploy/toolforge/admin-dispatcher.cjs}" --worker "$resource_class"
admin_status=$?
set -e
case "$admin_status" in
  0) report_work; exit 0 ;;
  75) ;;
  *) exit "$admin_status" ;;
esac

while true; do
  # PIDs are namespaced per container and are therefore commonly identical
  # across overlapping Toolforge pods. Include the Kubernetes pod hostname so
  # independent runs of the same scheduled worker never share an NFS receipt.
  claim_receipt="$worker_root/claim-$worker_instance_id-$$.json"
  rm -f -- "$claim_receipt"
  "$WIKI_ECON_BIN" \
    --data-dir "$WIKI_ECON_DATA_DIR" \
    --output-dir "$WIKI_ECON_OUTPUT_DIR" \
    fleet-claim \
    --queue-dir "$queue_dir" \
    --resource-class "$cli_resource_class" \
    --worker-id "$worker_id" \
    --lease-timeout-secs "$lease_timeout_secs" \
    --receipt "$claim_receipt"

  if [ ! -f "$claim_receipt" ]; then
    publish_requested 0
    if [ "$once" -eq 1 ]; then
      exit 0
    fi
    sleep "$idle_secs"
    continue
  fi

  read -r wiki snapshot task_id force_prepare < <(node -e '
const fs = require("node:fs");
const claim = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
process.stdout.write(`${claim.task.wiki} ${claim.task.snapshot} ${claim.task.task_id} ${claim.task.force_prepare === true ? "true" : "false"}\n`);
' "$claim_receipt")
  heartbeat_pid=""
  task_finished=0
  task_error="worker exited before fleet completion"
  finish_task() {
    local status=$?
    trap - EXIT INT TERM
    if [ -n "$heartbeat_pid" ]; then
      kill "$heartbeat_pid" 2>/dev/null || true
      wait "$heartbeat_pid" 2>/dev/null || true
    fi
    if [ "$task_finished" -eq 0 ] && [ -f "$claim_receipt" ]; then
      "$WIKI_ECON_BIN" \
        --data-dir "$WIKI_ECON_DATA_DIR" \
        --output-dir "$WIKI_ECON_OUTPUT_DIR" \
        fleet-fail --queue-dir "$queue_dir" --receipt "$claim_receipt" \
        --max-attempts "$max_attempts" --error "$task_error" || true
    fi
    rm -f -- "$claim_receipt"
    exit "$status"
  }
  trap finish_task EXIT
  trap 'task_error="fleet worker interrupted"; exit 130' INT
  trap 'task_error="fleet worker terminated"; exit 143' TERM

  (
    # Without its own output, a sleep left behind would keep the caller's log pipe open.
    while sleep "$heartbeat_secs" >/dev/null 2>&1; do
      "$WIKI_ECON_BIN" \
        --data-dir "$WIKI_ECON_DATA_DIR" \
        --output-dir "$WIKI_ECON_OUTPUT_DIR" \
        fleet-heartbeat --queue-dir "$queue_dir" --receipt "$claim_receipt" || {
          kill -TERM "$$"
          exit 1
        }
    done
  ) &
  heartbeat_pid=$!

  export WIKI_ECON_RUN_ID="fleet-$worker_id-$wiki-${task_id:0:12}-$(date -u +%Y%m%dT%H%M%SZ)-$$"
  export WIKI_ECON_PREPARE_SNAPSHOT="$snapshot"
  if [ "$force_prepare" = true ]; then
    export WIKI_ECON_PREPARE_REBUILD=1
  else
    export WIKI_ECON_PREPARE_REBUILD=0
  fi
  task_error="candidate preparation failed for $wiki/$snapshot"
  if [ "$force_prepare" != true ] && ready_index_matches "$wiki" "$snapshot"; then
    echo "=== fleet snapshot already has a validated ready candidate; skipping preparation wiki=$wiki snapshot=$snapshot ==="
    prepare_status=0
  else
    set +e
    "$prepare_wrapper" "$wiki"
    prepare_status=$?
    set -e
  fi
  if [ "$prepare_status" -eq 75 ]; then
    task_error="waiting for upstream patrol inventory for $wiki/$snapshot"
    "$WIKI_ECON_BIN" \
      --data-dir "$WIKI_ECON_DATA_DIR" \
      --output-dir "$WIKI_ECON_OUTPUT_DIR" \
      fleet-defer --queue-dir "$queue_dir" --receipt "$claim_receipt" \
      --retry-after-secs "$upstream_retry_secs" --reason "$task_error"
    task_finished=1
    kill "$heartbeat_pid" 2>/dev/null || true
    wait "$heartbeat_pid" 2>/dev/null || true
    heartbeat_pid=""
    rm -f -- "$claim_receipt"
    trap - EXIT INT TERM
    unset WIKI_ECON_RUN_ID WIKI_ECON_PREPARE_SNAPSHOT WIKI_ECON_PREPARE_REBUILD
    if [ "$once" -eq 1 ]; then
      exit 0
    fi
    continue
  fi
  if [ "$prepare_status" -ne 0 ]; then
    exit "$prepare_status"
  fi
  task_error="fleet completion failed for $wiki/$snapshot"
  "$WIKI_ECON_BIN" \
    --data-dir "$WIKI_ECON_DATA_DIR" \
    --output-dir "$WIKI_ECON_OUTPUT_DIR" \
    fleet-complete --queue-dir "$queue_dir" --receipt "$claim_receipt"
  task_finished=1
  kill "$heartbeat_pid" 2>/dev/null || true
  wait "$heartbeat_pid" 2>/dev/null || true
  heartbeat_pid=""
  rm -f -- "$claim_receipt"
  trap - EXIT INT TERM
  unset WIKI_ECON_RUN_ID WIKI_ECON_PREPARE_SNAPSHOT WIKI_ECON_PREPARE_REBUILD
  publish_requested 120
  report_work

  if [ "$once" -eq 1 ]; then
    exit 0
  fi
done
