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

# Le copie di report e tracce scadono qui per la loro data, non per confronto
# con il server (mai --delete): una cartella vuota o sbagliata dall'altra parte
# non deve cancellare niente. Un report tolto a mano dal server va tolto a mano
# anche qui.
days_ago() { date -u -v-"$1"d +%F 2>/dev/null || date -u -d "$1 days ago" +%F; }

# Report: 180 giorni da receivedDay, che il servizio scrive in fondo al file.
DIAG_DIR="$(dirname "$0")/../data/diagnostics"
mkdir -p "$DIAG_DIR"
rsync -az --include='SC-*.json' --exclude='*' \
  "${SOURCE}/diagnostics/" "${DIAG_DIR}/"
CUTOFF="$(days_ago 180)"
for file in "$DIAG_DIR"/SC-*.json; do
  [[ -f "$file" ]] || continue
  day="$(sed -nE 's/.*"receivedDay":"([0-9]{4}-[0-9]{2}-[0-9]{2})"\}$/\1/p' "$file")"
  [[ -z "$day" || "$day" > "$CUTOFF" ]] || rm -f "$file"
done
echo "diagnostic reports: $(find "$DIAG_DIR" -name 'SC-*.json' | wc -l | tr -d ' ')"

# Tracce grezze: 365 giorni dal nome del file. Si scaricano dopo gli eventi, ma
# una traccia parte almeno 10 secondi dopo il suo evento: quelle degli ultimi
# eventi possono mancare ancora, e il lettore li tiene in attesa.
TRACES_DIR="$(dirname "$0")/../data/traces"
LISTING="$(rsync --list-only "${SOURCE}/")"
ENTRY="$(grep -E '^[^ ]+ +[0-9,.]+ +[0-9/]+ +[0-9:]+ +traces( -> .*)?$' <<< "$LISTING" || true)"
case "$ENTRY" in
  '')
    echo "trace days: no traces folder on the server yet, local copy left as it is" ;;
  d*|l*) # un collegamento si segue: con la barra finale rsync entra nella cartella
    (umask 077 && mkdir -p "$TRACES_DIR")
    chmod 700 "$TRACES_DIR"
    rsync -rtz --include='????-??-??.sctp' --exclude='*' "${SOURCE}/traces/" "${TRACES_DIR}/" ;;
  *)
    echo "traces on the server is not a folder" >&2
    exit 1 ;;
esac
if [[ -d "$TRACES_DIR" ]]; then
  CUTOFF="$(days_ago 365)"
  for file in "$TRACES_DIR"/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].sctp; do
    [[ -f "$file" ]] || continue
    day="$(basename "$file" .sctp)"
    if [[ "$day" > "$CUTOFF" ]]; then chmod 600 "$file"; else rm -f "$file"; fi
  done
  echo "trace days: $(find "$TRACES_DIR" -name '????-??-??.sctp' | wc -l | tr -d ' ')"
fi
