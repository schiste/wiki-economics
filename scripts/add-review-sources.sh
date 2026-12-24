#!/usr/bin/env bash
# Give production the edit-review source files of tested languages. Needed once
# per language, BEFORE its promotion. Never replaces files that already exist.
# Usage: add-review-sources.sh WIKI=RUN...     (RUN: the run that passed the check)
set -euo pipefail

[ "$#" -gt 0 ] || { echo "Usage: add-review-sources.sh WIKI=RUN..." >&2; exit 2; }
for argument in "$@"; do
  [[ "$argument" =~ ^[a-z0-9_]+=[A-Za-z0-9_-]+$ ]] || { echo "Unsafe argument: $argument" >&2; exit 2; }
done

{
  echo "set -- $*"
  cat <<'REMOTE'
set -euo pipefail
base=/data/project/wiki-economics
data=$base/data
for argument in "$@"; do
  wiki=${argument%%=*}
  tested=$base/capacity/qualifications/$wiki/${argument#*=}
  [ -d "$tested/data/patrol/$wiki" ] || { echo "No tested sources: $wiki" >&2; exit 1; }
  if [ -e "$data/patrol/$wiki" ]; then
    echo "kept $wiki (already there)"
    continue
  fi
  copy=$(mktemp -d "$data/patrol/.$wiki.XXXXXX")
  cp -R "$tested/data/patrol/$wiki/." "$copy/"
  diff -qr "$tested/data/patrol/$wiki" "$copy"
  chmod 755 "$copy"
  for plans in "$tested/data/snapshots/$wiki"/*/; do
    month=$(basename "$plans")
    mkdir -p "$data/snapshots/$wiki/$month"
    for name in patrol-source-plan.json remote-inventory.json; do
      [ -f "$plans$name" ] || continue
      target=$data/snapshots/$wiki/$month/$name
      [ -e "$target" ] || cp "$plans$name" "$target"
      cmp "$plans$name" "$target"
    done
  done
  mv -Tn "$copy" "$data/patrol/$wiki"
  echo "added $wiki"
done
REMOTE
} | ssh -o BatchMode=yes "${TOOLFORGE_SSH_TARGET:-login.toolforge.org}" 'become wiki-economics bash -s'
