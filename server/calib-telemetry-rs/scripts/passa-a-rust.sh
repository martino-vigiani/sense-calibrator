#!/usr/bin/env bash
# Passaggio di calib-telemetry da Node a Rust, da lanciare SULLA VPS:
#   bash ~/calib-telemetry-rs/passa-a-rust.sh
#
# 1. prova il binario su una porta di loopback a parte (3097) leggendo i
#    file veri (solo GET: /health deve contare le stesse righe di Node);
#    i report diagnostici della prova vanno in una cartella temporanea;
# 2. ferma il processo Node di pm2 e avvia il binario sulla 3040 (stesso
#    nome pm2: `calib-telemetry`);
# 3. se il Rust non risponde entro 10 s, torna da solo a Node.
#
# Il codice Node resta in ~/calib-telemetry: il ritorno e'
# `bash ~/calib-telemetry-rs/torna-a-node.sh`.
set -euo pipefail

DIR="$HOME/calib-telemetry-rs"
BIN="$DIR/calib-telemetry-rs"
PROVA_PORT=3097
DATA=/var/lib/calib-telemetry

aspetta() { # aspetta <porta> <secondi>: 0 se /api/calib/health risponde 200
  local port=$1 max=$2 i=0
  while [ "$i" -lt "$((max * 10))" ]; do
    code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/api/calib/health" || true)
    [ "$code" = "200" ] && return 0
    sleep 0.1; i=$((i + 1))
  done
  return 1
}

righe() { # righe <porta>: sessionLines/eventV2Lines di /health
  curl -s "http://127.0.0.1:$1/health" | sed -E 's/.*"sessionLines":([0-9]+),"eventV2Lines":([0-9]+).*/\1 \2/'
}

[ -x "$BIN" ] || { echo "Manca $BIN: lancia prima scripts/deploy-rs.sh dal Mac." >&2; exit 1; }

echo ">>> [1/3] Prova del binario sulla porta $PROVA_PORT..."
PROVA_DIAG=$(mktemp -d /tmp/calib-rs-prova.XXXXXX)
PORT=$PROVA_PORT HOST=127.0.0.1 NODE_ENV=production DATA_PATH="$DATA/sessions.jsonl" \
  DATA_V2_PATH="$DATA/events-v2.jsonl" DIAG_DIR="$PROVA_DIAG/diagnostics" \
  "$BIN" >"$PROVA_DIAG/prova.log" 2>&1 &
PROVA_PID=$!
trap 'kill $PROVA_PID 2>/dev/null || true; rm -rf "$PROVA_DIAG"' EXIT
if ! aspetta $PROVA_PORT 5; then
  echo "Il binario non risponde sulla porta di prova. Log:" >&2
  cat "$PROVA_DIAG/prova.log" >&2; exit 1
fi
rust=$(righe $PROVA_PORT)
node=$(righe 3040 || true)
echo "    righe (sessioni eventi): node [$node] rust [$rust]"
if [ -n "$node" ] && [ "$node" != "$rust" ]; then
  # Una sessione arrivata fra le due letture sposta il conteggio: si riprova una volta.
  sleep 1; rust=$(righe $PROVA_PORT); node=$(righe 3040 || true)
  [ "$node" = "$rust" ] || { echo "Conteggi diversi fra Node e Rust: mi fermo." >&2; exit 1; }
fi
nope=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PROVA_PORT/api/calib/nope")
[ "$nope" = "404" ] || { echo "/api/calib/nope ha risposto $nope invece di 404." >&2; exit 1; }
kill $PROVA_PID; wait $PROVA_PID 2>/dev/null || true
trap - EXIT
rm -rf "$PROVA_DIAG"
echo "    ok."

echo ">>> [2/3] Fermo Node e avvio Rust sulla 3040..."
pm2 delete calib-telemetry
pm2 start "$DIR/ecosystem-rs.config.cjs"

echo ">>> [3/3] Controllo..."
if aspetta 3040 10; then
  pm2 save
  echo "Fatto: calib-telemetry gira in Rust."
  pm2 describe calib-telemetry | grep -E 'status|script path|uptime' || true
  curl -s https://subralabs.com/api/calib/health && echo
else
  echo "Il Rust non risponde sulla 3040: torno a Node." >&2
  bash "$DIR/torna-a-node.sh"
  exit 1
fi
