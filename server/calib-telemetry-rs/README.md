# calib-telemetry-rs

Riscrittura in Rust di [`../calib-telemetry/`](../calib-telemetry/) (Express 5,
Node 22): stesso contratto HTTP (percorsi, status, problem JSON con le chiavi
nello stesso ordine, header, CORS, quote), stessi file su disco byte per byte
(`sessions.jsonl`, `events-v2.jsonl`, `diagnostics/SC-*.json` con permessi e
mtime), stesse variabili d'ambiente, stesso nome pm2 e stessa porta. Il JS resta
la specifica: le differenze volute sono in [DEVIAZIONI.md](DEVIAZIONI.md).

Il contratto non viene copiato: il binario incorpora al build
`../calib-telemetry/contract/*.schema.json` (gli stessi file fissati con lo
SHA-256 dai test JS e dal sito) e li interpreta con un validatore del
sottoinsieme JSON Schema usato, porting di `events-v2.js`.

## Misure (VPS, copia dei dati veri, 2700 richieste miste)

| | Node | Rust | |
|---|---|---|---|
| RSS a riposo | 63,2 MiB | 1,5 MiB | −98% |
| RSS dopo il carico | 109,4 MiB | 2,3 MiB | −98% |
| CPU per richiesta | 959–1204 µs | 133 µs | −87% |
| GET /health, p50 | 6,5 ms | 0,3 ms | righe contate in memoria |
| CPU a riposo | 60–80 ms/min | 0 | |
| avvio | 146–197 ms | 5–15 ms | |
| disco | 4,8 MB (codice + node_modules) | 1,2 MB (binario statico) | −75% |

Processo in produzione oggi: 76,5 MiB. Misure ripetibili con
`node tools/misura.mjs --rust <bin> [--data <cartella da copiare>]`.

## Uso

```sh
cargo build --release                     # target/release/calib-telemetry-rs
PORT=3040 DATA_PATH=... DATA_V2_PATH=... target/release/calib-telemetry-rs
```

Variabili: quelle di server.js (`PORT`, `DATA_PATH`, `DATA_V2_PATH`,
`DIAG_DIR`, `DIAG_DIR_LIMIT`, `DIAG_MAX_FILES`, `DIAG_DAILY_MAX_REPORTS`,
`DIAG_DAILY_MAX_BYTES`, `DIAG_IP_DAY_MAX`, `NODE_ENV=test` per
`/__test/throw-500`) piu' `HOST` (default `127.0.0.1`, come il `listen` di
server.js). Come server.js, nessun `.env`.

## Test

```sh
bash scripts/test.sh            # payload dal browser, cargo test, banco Node contro Rust
```

- `cargo test`: 58 test, compreso il porting dei quattro `*.test.js`.
- Banco di parita' ([tools/parity/README.md](tools/parity/README.md)): 145 casi,
  ~13.800 passi confrontati fra Node e Rust (risposte, file, permessi, mtime,
  log). Node contro Node: tutto PASS. Node contro Rust: tutto PASS, con 84 passi
  non eseguiti perche' coperti da una deviazione nota (`tools/parity/lib/deviazioni.mjs`).
- `tools/genera-payload.mjs` scrive in `tests/payload/` (non versionata) i
  payload piu' grandi costruiti con i builder veri della pagina.

## Deploy (lo fa la sessione principale, non il codice)

Sulla VPS tutto sta in `~/calib-telemetry-rs/`, fuori da `~/calib-telemetry`
(che il deploy Node riscrive con `rsync --delete`).

```sh
bash server/calib-telemetry-rs/scripts/deploy-rs.sh   # dal Mac: test, build musl, copia (non tocca pm2)
ssh martino@91.99.217.255 bash ~/calib-telemetry-rs/passa-a-rust.sh   # prova su 3097, poi cambio su 3040
ssh martino@91.99.217.255 bash ~/calib-telemetry-rs/torna-a-node.sh   # ritorno a Node
```

`passa-a-rust.sh` prova il binario sulla 3097 leggendo i file veri (solo GET:
`/health` deve contare le stesse righe del Node in esecuzione), poi sostituisce
il processo pm2 `calib-telemetry` e, se la 3040 non risponde entro 10 s, torna da
solo a Node. Dopo il passaggio i deploy si fanno con `deploy-rs.sh --reload`;
`scripts/deploy-telemetry-server.sh` aggiorna solo il codice Node di ritorno.

Il cron `quality-report-runner.mjs` (04:10) non cambia: legge `sessions.jsonl`
scritto dal Rust e produce lo stesso report (verificato sulla VPS su copie).
