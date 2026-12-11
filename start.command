#!/bin/zsh
set -eu

cd -- "${0:A:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  print -u2 '请先安装 Node.js 22 或更高版本（含 npm）。'
  exit 1
fi

if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
  print -u2 '请使用 Node.js 22 或更高版本。'
  exit 1
fi

if [[ ! -f node_modules/undici/package.json ]]; then
  npm ci --offline --ignore-scripts --no-audit --no-fund
fi

exec node storyboard_workflow_v1/server.mjs
