#!/usr/bin/env bash
set -euo pipefail
exec node "$(dirname "$0")/../data-build/preview-experiments.js"
