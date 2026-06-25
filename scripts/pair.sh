#!/usr/bin/env bash
# One-time device pairing helper.
# Starts the service, waits for the QR ASCII the entrypoint writes to
# "<logging.file>.qrcode.txt", and prints it. Scan it from your phone:
#   WhatsApp > Linked Devices > Link a device.
# Credentials persist in `authDir`, so you only need to do this once.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export WHATSAPP_CONFIG="${WHATSAPP_CONFIG:-$ROOT/config/config.json}"
[[ -f "$WHATSAPP_CONFIG" ]] || { echo "Config not found: $WHATSAPP_CONFIG" >&2; exit 1; }

# logging.file is relative to the repo root; the QR file is "<that>.qrcode.txt".
LOGFILE="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.env.WHATSAPP_CONFIG,'utf8')).logging.file)")"
QR="$ROOT/${LOGFILE#./}.qrcode.txt"

rm -f "$QR"
echo "Starting service to pair… (Ctrl-C to stop once linked)"
node "$ROOT/dist/index.js" &
PID=$!
trap 'kill "$PID" 2>/dev/null || true' EXIT

echo "Waiting for QR at: $QR"
for _ in $(seq 1 90); do
  [[ -f "$QR" ]] && break
  sleep 1
done

if [[ -f "$QR" ]]; then
  echo "----- scan this in WhatsApp > Linked Devices -----"
  cat "$QR"
  echo "--------------------------------------------------"
  echo "Leave this running until you see 'connected' in the log, then Ctrl-C."
else
  echo "No QR appeared in 90s — the device may already be paired. Check $LOGFILE." >&2
fi

wait "$PID"
