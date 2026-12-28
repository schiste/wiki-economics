#!/usr/bin/env bash
set -euo pipefail
# The framework calls this with --project=wiktionary --name=cohorts.
exec node "$(dirname "$0")/../../../data-build/preview-site-file.js" "projects/${1#--project=}/${2#--name=}.json"
