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
# Send one script that unpacks the package, runs it and removes it again.
{
  # shellcheck disable=SC2016 # expanded on Toolforge
  echo 'set -euo pipefail; folder=$(mktemp -d); trap '"'"'rm -rf "$folder"'"'"' EXIT'
  # shellcheck disable=SC2016
  echo 'base64 -d <<"PACKAGE" | tar -xzf - -C "$folder"'
  COPYFILE_DISABLE=1 tar --no-xattrs --exclude __pycache__ -czf - toolforge_check | base64
  echo PACKAGE
  # shellcheck disable=SC2016
  echo 'cd "$folder"'
  echo "python3 -B -m toolforge_check $*"
} | ssh -o BatchMode=yes "${TOOLFORGE_SSH_TARGET:-login.toolforge.org}" 'become wiki-economics bash -s'
