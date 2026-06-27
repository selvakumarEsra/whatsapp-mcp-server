#!/usr/bin/env bash
# Launch the public API gateway (separate process from the WhatsApp server).
# Requires a `gateway` block in the config; the gateway proxies to the loopback
# WhatsApp HTTP bridge (config.http) and is itself fronted by Caddy for TLS.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export WHATSAPP_CONFIG="${WHATSAPP_CONFIG:-$ROOT/config/config.json}"

[[ -f "$WHATSAPP_CONFIG" ]] || { echo "Config not found: $WHATSAPP_CONFIG" >&2; exit 1; }
[[ -f "$ROOT/dist/gateway.js" ]] || { echo "dist/gateway.js missing — run 'npm run build' first." >&2; exit 1; }

exec node "$ROOT/dist/gateway.js"
