#!/usr/bin/env bash
# Deploy di calib-telemetry in Rust, lanciato dal Mac (radice del repo o
# qualunque cartella):
#   bash server/calib-telemetry-rs/scripts/deploy-rs.sh            # test, build, copia (non tocca il servizio)
#   bash server/calib-telemetry-rs/scripts/deploy-rs.sh --reload   # ...e riavvia pm2 se gira gia' il Rust
#
# Sulla VPS va tutto in ~/calib-telemetry-rs/ (binario statico, config pm2,
# script di passaggio e ritorno): fuori da ~/calib-telemetry, che il deploy
# Node (scripts/deploy-telemetry-server.sh, rsync --delete) riscrive.
# Il primo passaggio da Node a Rust lo fa passa-a-rust.sh sul server.
set -euo pipefail

VPS="${VPS:-martino@91.99.217.255}"
REMOTE=calib-telemetry-rs
TARGET=x86_64-unknown-linux-musl
CRATE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$CRATE"

echo ">>> [1/4] Test (cargo test + banco Node contro Rust)..."
node tools/genera-payload.mjs >/dev/null
cargo test --release
cargo build --release
node tools/parity/run.mjs --rust target/release/calib-telemetry-rs --no-slow

echo ">>> [2/4] Compilo il binario per la VPS ($TARGET)..."
cargo zigbuild --release --target "$TARGET"
BIN="target/$TARGET/release/calib-telemetry-rs"
ls -l "$BIN"

echo ">>> [3/4] Copio binario e script sulla VPS..."
ssh "$VPS" "mkdir -p $REMOTE"
# Nome temporaneo e rename atomico: il processo in esecuzione tiene il vecchio inode.
rsync -az "$BIN" "$VPS:$REMOTE/calib-telemetry-rs.new"
ssh "$VPS" "chmod 755 $REMOTE/calib-telemetry-rs.new && mv $REMOTE/calib-telemetry-rs.new $REMOTE/calib-telemetry-rs"
rsync -az scripts/passa-a-rust.sh scripts/torna-a-node.sh scripts/ecosystem-rs.config.cjs "$VPS:$REMOTE/"

echo ">>> [4/4] Verifica del binario sul server..."
ssh "$VPS" "file $REMOTE/calib-telemetry-rs 2>/dev/null || true; ls -l $REMOTE/calib-telemetry-rs"

if [ "${1:-}" = "--reload" ]; then
  if ssh "$VPS" "pm2 describe calib-telemetry 2>/dev/null | grep -q 'calib-telemetry-rs'"; then
    ssh "$VPS" "pm2 reload calib-telemetry --update-env"
    curl --retry 5 --retry-all-errors --retry-delay 1 -fsS https://subralabs.com/api/calib/health && echo
    echo "Processo Rust riavviato."
  else
    echo "Sulla VPS gira ancora Node: per passare a Rust usa ~/$REMOTE/passa-a-rust.sh sul server."
  fi
fi
echo "Deploy completato."
