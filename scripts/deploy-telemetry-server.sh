#!/usr/bin/env bash
# deploy-telemetry-server.sh — pubblica calib-telemetry (Rust) sul VPS.
# Uso: ./scripts/deploy-telemetry-server.sh [--dry-run]
#
# Il server gira sul VPS sotto pm2 (`calib-telemetry`, porta 3040, nginx
# /api/calib/) come binario statico in ~/calib-telemetry-rs/. I dati stanno
# in /var/lib/calib-telemetry e non vengono toccati. Sul VPS non servono
# Node né node_modules: si compila tutto qui.
#
# Passi: test (cargo test + banco Node contro Rust), binario musl con
# cargo zigbuild, copia con rename atomico, pm2 reload, health pubblico.
# Server nuovo: dopo il primo deploy, sul VPS
#   pm2 start ~/calib-telemetry-rs/ecosystem-rs.config.cjs && pm2 save
set -euo pipefail

HOST="martino@85.190.127.14"
REMOTE="calib-telemetry-rs"
TARGET=x86_64-unknown-linux-musl
CRATE="$(cd "$(dirname "$0")/../server/calib-telemetry-rs" && pwd)"
BIN="$CRATE/target/$TARGET/release/calib-telemetry-rs"

# Un argomento sbagliato non deve mai diventare un deploy.
if [[ $# -gt 1 || ( $# -eq 1 && "$1" != "--dry-run" ) ]]; then
  echo "uso: $0 [--dry-run]" >&2
  exit 2
fi
if [[ "${1:-}" == "--dry-run" ]]; then
  echo "dry run: test → cargo zigbuild → rsync $BIN e ecosystem-rs.config.cjs in $HOST:~/$REMOTE/ → pm2 reload calib-telemetry → health"
  exit 0
fi

echo "==> test locali"
(cd "$CRATE" && bash scripts/test.sh --no-slow) || { echo "✗ test falliti: niente deploy" >&2; exit 1; }

echo "==> binario per il VPS ($TARGET)"
(cd "$CRATE" && cargo zigbuild --release --target "$TARGET")

echo "==> copia in $HOST:~/$REMOTE/"
# Nome temporaneo e rename atomico: il processo in esecuzione tiene il vecchio inode.
rsync -az "$BIN" "$HOST:$REMOTE/calib-telemetry-rs.new"
rsync -az "$CRATE/scripts/ecosystem-rs.config.cjs" "$HOST:$REMOTE/"

echo "==> pm2 reload"
ssh "$HOST" "cd $REMOTE && chmod 755 calib-telemetry-rs.new && mv calib-telemetry-rs.new calib-telemetry-rs && pm2 reload calib-telemetry --update-env"

echo "==> health"
# PM2 può rispondere prima che la porta torni pronta. Si ritenta solo la
# lettura health, mai il deploy; `curl && echo` nascondeva il fallimento a set -e.
CALIB_HEALTH_OK=0
for attempt in 1 2 3 4 5; do
  if curl --connect-timeout 3 --max-time 5 -fsS https://subralabs.com/api/calib/health; then
    echo
    CALIB_HEALTH_OK=1
    break
  fi
  [[ "$attempt" -eq 5 ]] || sleep 2
done
if [[ "$CALIB_HEALTH_OK" -ne 1 ]]; then
  echo "✗ health non riuscito dopo 5 tentativi: binario caricato, servizio da verificare" >&2
  exit 1
fi
echo "✓ deploy completato"
