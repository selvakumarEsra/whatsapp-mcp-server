#!/usr/bin/env bash
# Launch the WhatsApp MCP + HTTP API service.
# The process serves the MCP channel over stdio AND (when `http` is configured)
# the loopback HTTP API. Relative paths in the config resolve from the repo root
# (the entrypoint chdir's there), so this script works from any cwd.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export WHATSAPP_CONFIG="${WHATSAPP_CONFIG:-$ROOT/config/config.json}"

if [[ ! -f "$WHATSAPP_CONFIG" ]]; then
  echo "Config not found: $WHATSAPP_CONFIG" >&2
  echo "Copy config.example.json to config/config.json and edit it." >&2
  exit 1
fi
if [[ ! -f "$ROOT/dist/index.js" ]]; then
  echo "dist/index.js missing — run 'npm run build' first." >&2
  exit 1
fi

exec node "$ROOT/dist/index.js"
