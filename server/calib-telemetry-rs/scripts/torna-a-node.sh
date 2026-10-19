#!/usr/bin/env bash
# Ritorno da Rust a Node, da lanciare SULLA VPS:
#   bash ~/calib-telemetry-rs/torna-a-node.sh
# Il codice Node e i suoi node_modules restano in ~/calib-telemetry.
set -euo pipefail

NODE_DIR="$HOME/calib-telemetry"
[ -d "$NODE_DIR/node_modules" ] || {
  echo "$NODE_DIR/node_modules non c'e': prima 'cd $NODE_DIR && npm ci --omit=dev'." >&2; exit 1; }

pm2 delete calib-telemetry 2>/dev/null || true
cd "$NODE_DIR"
pm2 start ecosystem.config.js
pm2 save
for _ in $(seq 1 50); do
  curl -fsS -o /dev/null http://127.0.0.1:3040/api/calib/health && { echo "calib-telemetry gira di nuovo in Node."; exit 0; }
  sleep 0.2
done
echo "Node non risponde sulla 3040: controlla 'pm2 logs calib-telemetry'." >&2
exit 1
