#!/usr/bin/env bash
set -euo pipefail

scripts/static/node_modules/.bin/knip --config knip.config.mjs --include files,exports,dependencies
scripts/static/node_modules/.bin/stylelint --config scripts/static/stylelint.config.mjs site/src/style.css
node --test scripts/static/browser-cache.test.mjs
