#!/usr/bin/env bash
# Tutti i test del Rust: payload dai builder del browser, cargo test, banco
# Node contro Rust (serve node_modules in ../calib-telemetry: `npm ci` la' una volta).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
node tools/genera-payload.mjs
cargo test --release
cargo build --release
node tools/parity/run.mjs --rust target/release/calib-telemetry-rs "$@"
