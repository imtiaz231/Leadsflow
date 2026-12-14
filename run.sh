#!/usr/bin/env bash
# LeadFlow launcher (Mac/Linux/Git Bash): setup, seed demo data, start.
set -e
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || { echo "Node.js 22.5+ is required: https://nodejs.org"; exit 1; }
[ "$(node -p "process.versions.node.split('.')[0]")" -ge 22 ] || { echo "Node.js 22+ required (found $(node -v)). Install the current LTS from https://nodejs.org"; exit 1; }
node server/setup.js
[ -d node_modules ] || npm install --no-audit --no-fund
case "${1:-start}" in
  test) npm test ;;
  reset) rm -f data/leadflow.db*; echo "Database reset." ;;
  *) node --no-warnings server/seed.js; exec node --no-warnings server/index.js ;;
esac
