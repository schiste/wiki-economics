#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck disable=SC1091
. "$ROOT/scripts/lib/wiki_econ.sh"
wiki_econ_init_runtime
wiki_econ_ensure_local_dirs

: "${WIKI_ECON_BIN:?The tables about people require WIKI_ECON_BIN}"
export NO_COLOR=1 WIKI_ECON_LOG_ANSI=0
exec "$ROOT/deploy/toolforge/run-with-lock.sh" "$WIKI_ECON_DATA_DIR/.people.lock" people 86400 \
  node "$ROOT/deploy/toolforge/people-job.cjs"
