#!/usr/bin/env bash
# pull-telemetry.sh — rsync calibration telemetry from the VPS into data/telemetry/
# Usage: ./scripts/pull-telemetry.sh
#   sessions.jsonl   v1 (one line per complete Quick calibration)
#   events-v2.jsonl  v2 events (quick, guided, range, flash, save, rest, landing)
#   ../diagnostics/  reports people chose to send, one file each (SC-….json)
set -euo pipefail

REMOTE_USER="martino"
REMOTE_HOST="85.190.127.14"
REMOTE_DIR="/var/lib/calib-telemetry"
LOCAL_DIR="$(dirname "$0")/../data/telemetry"

mkdir -p "$LOCAL_DIR"

rsync -az --progress \
  "${REMOTE_USER}@${REMOTE_HOST}:${REMOTE_DIR}/sessions.jsonl" \
  "${LOCAL_DIR}/sessions.jsonl"
echo "v1 lines received: $(wc -l < "${LOCAL_DIR}/sessions.jsonl")"

rsync -az "${REMOTE_USER}@${REMOTE_HOST}:${REMOTE_DIR}/events-v2.jsonl" \
  "${LOCAL_DIR}/events-v2.jsonl"
echo "v2 lines received: $(wc -l < "${LOCAL_DIR}/events-v2.jsonl")"

# I report restano anche qui al massimo quanto sul server (180 giorni): --delete
# toglie dalla copia locale quelli che il servizio ha già cancellato.
DIAG_DIR="$(dirname "$0")/../data/diagnostics"
mkdir -p "$DIAG_DIR"
rsync -az --delete --include='SC-*.json' --exclude='*' \
  "${REMOTE_USER}@${REMOTE_HOST}:${REMOTE_DIR}/diagnostics/" "${DIAG_DIR}/"
echo "diagnostic reports: $(find "$DIAG_DIR" -name 'SC-*.json' | wc -l | tr -d ' ')"
