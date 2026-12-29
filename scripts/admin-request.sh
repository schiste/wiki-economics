#!/usr/bin/env bash
# Submit an admin request on Toolforge over SSH, without a browser.
# Usage: admin-request.sh onboard|test|promote|prepare|rebuild|retry|cancel|status ...
# Run it without arguments for the full list. End with "wait" to see the result.
set -euo pipefail

for argument in "$@"; do
  case "$argument" in
    *[!A-Za-z0-9_.=-]*|'') echo "Unsafe argument: $argument" >&2; exit 2 ;;
  esac
done

# shellcheck disable=SC2016 # expanded on Toolforge
{
  echo 'set -euo pipefail'
  echo 'pod=$(kubectl get pods -l name=wiki-economics --field-selector=status.phase=Running -o name | head -n 1)'
  echo '[ -n "$pod" ] || { echo "The web server is not running" >&2; exit 1; }'
  echo 'operator=WIKI_ECON_ADMIN_LOCAL_OPERATOR=ssh-${SUDO_USER:-unknown}'
  echo "command='node /workspace/deploy/toolforge/admin-request.cjs $*'"
  echo 'exec kubectl exec "$pod" -- env "$operator" /cnb/lifecycle/launcher bash -c "$command"'
} | ssh -o BatchMode=yes "${TOOLFORGE_SSH_TARGET:-login.toolforge.org}" 'become wiki-economics bash -s'
