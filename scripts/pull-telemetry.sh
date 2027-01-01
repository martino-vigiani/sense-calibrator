#!/usr/bin/env bash
# pull-telemetry.sh — rsync calibration telemetry from the VPS into data/telemetry/
# Usage: ./scripts/pull-telemetry.sh
#   sessions.jsonl   v1 (one line per complete Quick calibration)
#   events-v2.jsonl  v2 events (quick, guided, range, flash, save, rest, landing)
#   ../diagnostics/  reports people chose to send, one file each (SC-….json)
#   ../traces/       raw traces, one file per UTC day (YYYY-MM-DD.sctp)
#
# CALIB_PULL_SOURCE replaces the remote folder, for tests with a local stand-in.
set -euo pipefail

REMOTE_USER="martino"
REMOTE_HOST="85.190.127.14"
REMOTE_DIR="/var/lib/calib-telemetry"
SOURCE="${CALIB_PULL_SOURCE:-${REMOTE_USER}@${REMOTE_HOST}:${REMOTE_DIR}}"
LOCAL_DIR="$(dirname "$0")/../data/telemetry"

mkdir -p "$LOCAL_DIR"

rsync -az --progress \
  "${SOURCE}/sessions.jsonl" \
  "${LOCAL_DIR}/sessions.jsonl"
echo "v1 lines received: $(wc -l < "${LOCAL_DIR}/sessions.jsonl")"

rsync -az "${SOURCE}/events-v2.jsonl" \
  "${LOCAL_DIR}/events-v2.jsonl"
echo "v2 lines received: $(wc -l < "${LOCAL_DIR}/events-v2.jsonl")"

# I report restano anche qui al massimo quanto sul server (180 giorni): --delete
# toglie dalla copia locale quelli che il servizio ha già cancellato.
DIAG_DIR="$(dirname "$0")/../data/diagnostics"
mkdir -p "$DIAG_DIR"
rsync -az --delete --include='SC-*.json' --exclude='*' \
  "${SOURCE}/diagnostics/" "${DIAG_DIR}/"
echo "diagnostic reports: $(find "$DIAG_DIR" -name 'SC-*.json' | wc -l | tr -d ' ')"

# Tracce grezze, dopo gli eventi: così un evento scaricato ha già la sua traccia.
# Stessa regola dei report: --delete toglie qui i giorni cancellati dal server
# (365 giorni). Finché la cartella sul server non esiste non è un errore.
TRACES_DIR="$(dirname "$0")/../data/traces"
LISTING="$(rsync --list-only "${SOURCE}/")"
if grep -Eq '^d.* traces$' <<< "$LISTING"; then
  (umask 077 && mkdir -p "$TRACES_DIR")
  chmod 700 "$TRACES_DIR"
  rsync -rtz --delete --include='????-??-??.sctp' --exclude='*' "${SOURCE}/traces/" "${TRACES_DIR}/"
  find "$TRACES_DIR" -name '????-??-??.sctp' -exec chmod 600 {} +
  echo "trace days: $(find "$TRACES_DIR" -name '????-??-??.sctp' | wc -l | tr -d ' ')"
else
  echo "trace days: no traces folder on the server yet, local copy left as it is"
fi
