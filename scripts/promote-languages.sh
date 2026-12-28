#!/usr/bin/env bash
# Promote tested languages one after another. Stops at the first failure.
# Each line of the input is one language: WIKI run=RUN [METRIC=ROWS...]
# Usage: promote-languages.sh < LIST     (give production the review sources first)
set -euo pipefail

request=${WIKI_ECON_ADMIN_REQUEST:-$(dirname "$0")/admin-request.sh}
languages=()
while read -r line || [ -n "$line" ]; do
  [ -z "$line" ] && continue
  [[ "$line" =~ ^[a-z0-9_]+\ run=[A-Za-z0-9_-]+(\ [a-z_]+=[1-9][0-9]*)*$ ]] || { echo "Wrong line: $line" >&2; exit 2; }
  languages+=("$line")
done
[ "${#languages[@]}" -gt 0 ] || { echo "Usage: promote-languages.sh < LIST" >&2; exit 2; }

done_count=0
for line in "${languages[@]}"; do
  read -ra words <<<"$line"
  echo "Promoting ${words[0]}"
  # The registry revision is read when the request is made, so wait for each one.
  if ! "$request" promote "${words[@]}" wait </dev/null; then
    echo "Stopped at ${words[0]}: $done_count of ${#languages[@]} promoted" >&2
    exit 1
  fi
  done_count=$((done_count + 1))
done
echo "Promoted $done_count"
