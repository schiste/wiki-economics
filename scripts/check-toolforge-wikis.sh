#!/usr/bin/env bash
# Run scripts/toolforge_check on Toolforge. It reads there and copies no data back.
# Usage: check-toolforge-wikis.sh tested WIKI... | live [WIKI...]
set -euo pipefail

for argument in "$@"; do
  case "$argument" in
    *[!a-z0-9_]*|'') echo "Unsafe argument: $argument" >&2; exit 2 ;;
  esac
done

cd "$(dirname "$0")"
COPYFILE_DISABLE=1 tar --exclude __pycache__ -cf - toolforge_check |
  ssh -o BatchMode=yes "${TOOLFORGE_SSH_TARGET:-login.toolforge.org}" \
    "become wiki-economics bash -c 'd=\$(mktemp -d) && trap \"rm -rf \$d\" EXIT && tar -xf - -C \$d && cd \$d && python3 -B -m toolforge_check $*'"
