#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

dependencies="$(sha256sum package.json package-lock.json && node --version)"
stamp=node_modules/.cartazes-dependencies
if [[ ! -f "$stamp" ]] || [[ "$(cat "$stamp")" != "$dependencies" ]] || [[ ! -x node_modules/.bin/nest ]]; then
  npm ci --include=dev --ignore-scripts --no-audit --no-fund --fetch-timeout=20000 --fetch-retries=1
  printf '%s\n' "$dependencies" > "$stamp"
fi

node node_modules/puppeteer/lib/cjs/puppeteer/node/cli.js browsers install chrome
npm run build
test -s dist/main.js
