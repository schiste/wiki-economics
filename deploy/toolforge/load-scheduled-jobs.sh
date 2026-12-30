#!/usr/bin/env bash
set -euo pipefail

# Toolforge CLI 0.3.9 starts every unscheduled definition as a one-off when a
# manifest is loaded. Normal deployment must therefore load only this explicit
# schedule allowlist. The legacy definitions stay in jobs.yaml for deliberate
# `toolforge jobs load --job <name> ...` execution.

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
MANIFEST="${1:-$ROOT/deploy/toolforge/jobs.yaml}"

[ -f "$MANIFEST" ] || {
  echo "Toolforge jobs manifest is missing: $MANIFEST" >&2
  exit 1
}

scheduled_jobs=(
  wiki-econ-fleet-controller
  wiki-econ-fleet-small-a
  wiki-econ-fleet-small-b
  wiki-econ-fleet-medium
  wiki-econ-fleet-medium-b
  wiki-econ-fleet-isolated
  wiki-econ-admin-dispatcher
  wiki-econ-artifact-scrub
  wiki-econ-log-trim
  wiki-econ-fingerprint-check
  wiki-econ-match-quote-pages
  wiki-econ-people
)
on_demand_jobs=(
  wiki-econ-publish-ready
  wiki-econ-prepare-nlwiki
  wiki-econ-prepare-ptwiki
  wiki-econ-prepare-frwiki
  wiki-econ-prepare-itwiki
  wiki-econ-prepare-svwiki
  wiki-econ-prepare-elwiki
  wiki-econ-refresh
  wiki-econ-ingest
  wiki-econ-compute
  wiki-econ-site
  wiki-econ-pipeline-ingest
  wiki-econ-pipeline-metrics
  wiki-econ-pipeline-lifecycle
  wiki-econ-pipeline-page-week
  wiki-econ-pipeline-patrol
  wiki-econ-pipeline-publish
)

delete_if_loaded() {
  local job_name=$1
  if toolforge jobs show "$job_name" >/dev/null 2>&1; then
    echo "==> Removing existing job definition: $job_name"
    toolforge jobs delete "$job_name"
  fi
}

for job_name in "${on_demand_jobs[@]}"; do
  # An operator can put an on-demand job on a schedule. A reload must not end it.
  if [[ "$(toolforge jobs show "$job_name" 2>/dev/null)" == *"scheduled:"* ]]; then
    echo "==> Keeping the operator's schedule: $job_name"
    continue
  fi
  delete_if_loaded "$job_name"
done

for job_name in "${scheduled_jobs[@]}"; do
  delete_if_loaded "$job_name"
  echo "==> Loading scheduled job: $job_name"
  toolforge jobs load --job "$job_name" "$MANIFEST"
done

echo "==> Scheduled Toolforge pipeline jobs loaded; one-off jobs remain on-demand only"
