# calib-telemetry-rs — architettura e deviazioni

## Regole

1. **Il JS e' la specifica.** `server.js`, `events-v2.js`, `diagnostics.js` e
   le librerie che usano (Express 5.2, router 2.2, body-parser 2.3, type-is
   2.1, content-type 2.0, raw-body 3, iconv-lite 0.7, proxy-addr 2.0 con
   ipaddr.js 1.9, finalhandler 2.1, encodeurl 2.0, etag) sono stati letti e
   portati con i loro casi limite. Ogni differenza voluta sta qui sotto.
2. Commenti e log in italiano; le righe di log del servizio sono quelle di
   Node, identiche (il banco le confronta).
3. Niente `unwrap` su input remoto, limiti su ogni body, nessun panic
   raggiungibile da fuori (un panic resterebbe comunque confinato alla
   connessione: `panic = "unwind"`, tokio lo cattura).
4. Dipendenze: tokio, hyper, http-body-util, bytes, miniz_oxide. Tutto il
   resto e' scritto qui (JSON in stile JS, validatore JSON Schema, SHA-1 per
   l'ETag, base64, CRC32, proxy-addr/ipaddr.js, content-type, iconv per
   utf-8/16/32, encodeurl, date ISO).

## Mappa JS → Rust

| JS | Rust |
|---|---|
| `server.js` (catena Express, route, error handler) | `src/app.rs` |
| `server.js` (validateBody v1, record) | `src/v1.rs` |
| `events-v2.js` (`check`, `validateEventV2`) | `src/schema.rs` |
| `diagnostics.js` (codici, salvataggio, scansione) + diagStore | `src/diag.rs` |
| `traces.js` (parti binarie, file al giorno) | `src/traces.rs` |
| quote per IP, `pruneRateLimits` | `src/limits.rs` |
| `express.json` / `req.is` | `src/body.rs` |
| `req.ip` con `trust proxy: loopback` | `src/ip.rs` |
| `res.json` (ETag, 304), Node headers | `src/http.rs` |
| `JSON.parse` / `JSON.stringify` / `Number#toString` | `src/js.rs`, `src/util.rs` |
| `app.listen`, segnali | `src/main.rs`, `src/serve.rs` |
| `*.test.js` | `src/tests.rs` (+ test unitari in ogni modulo) |

Pezzi presi da `gattoserver/Backend-rs` (stesso autore, adattati, citati nei
file): adattatore hyper e accept loop (`serve.rs`), decompressore gzip
incrementale (`body.rs`), header di Node e lettura del body (`http.rs`),
`js_num`, `iso_ms`, `encode_url`, `escape_html`, `js_number` (`util.rs`), macro
di log.

## Scelte

- **Valori JSON con la semantica di V8** (`js.rs`): stringhe in unita' UTF-16
  (un surrogato spaiato resta tale e torna come `\ud800`, `length` conta le
  unita'), numeri double scritti come `Number#toString`, ordine delle chiavi di
  JS (indici di array prima, poi inserimento; chiave ripetuta: posizione della
  prima, valore dell'ultima), `-0` → `0`. Parser, serializzatore e distruttore
  sono iterativi: un body da 512 KB di `[[[[…` non consuma lo stack (V8
  accetta qualunque profondita').
- **Il validatore interpreta lo schema vero**, compilato all'avvio dai file del
  contratto incorporati con `include_str!` (nessuna terza copia del
  contratto). Stesso ordine dei controlli e stessi testi del JS: il `detail`
  dei 400 e' identico (verificato su tutte le fixture e su ~6.000 mutazioni).
- **Un thread** (tokio `current_thread`), nessun pool bloccante usato: il
  processo ha 1 thread. Le scritture su disco sono sincrone come in Node (righe
  piccole, append di una riga intera per `write`).
- **Timer minimi.** Pulizia dei report: all'avvio e ogni 24 ore (come Node).
  Pulizia delle quote: in Node un `setInterval` di 5 minuti per sempre; qui un
  timer esiste solo finche' le mappe delle quote hanno voci, e si ferma quando
  si svuotano (a riposo: 0 risvegli, CPU 0).
- **JSONL senza riletture** (`src/jsonl.rs`). Node a ogni evento fa
  stat + mkdir + open + write + close, e a ogni `/health` rilegge per intero
  entrambi i JSONL. Qui il file resta aperto in append e a ogni richiesta resta
  solo lo stat del percorso (serve per il tetto dei 50 MB): se il percorso non e'
  piu' lo stesso file (rotazione, cancellazione, sostituzione) o ha cambiato
  permessi/proprietario (ctime diverso), si riapre con mkdir come fa Node. Le
  righe per `/health` stanno in memoria con l'identita' del file (dispositivo,
  inode, dimensione, mtime e ctime al ns): le nostre righe le aggiornano,
  qualunque scrittura esterna cambia il ctime e fa ricontare. Stesse risposte
  (caso `files/modifiche-esterne-jsonl` del banco), costo per `/health` da O(file)
  a due stat.
- **Totali della cartella diagnostica in memoria** come in Node: un POST e
  `/health` non leggono la cartella. La scansione ordina i nomi come
  `readdirSync` (libuv), cosi' un errore a meta' lascia lo stesso stato.
- Binario musl statico, `opt-level=3`, LTO fat, `codegen-units=1`, strip:
  1,2 MB.

## Deviazioni note

Tutte riguardano richieste che un client reale (la pagina, attraverso nginx)
non manda. Il banco le salta con `--rust` (`tools/parity/lib/deviazioni.mjs`).

- **Richieste malformate (parser HTTP di hyper invece di llhttp).**
  - request-target con `<`, `>`, `"`, `^`, `` ` ``: 400 senza corpo (Node li
    accetta e risponde 404). I browser li codificano sempre.
  - `#fragment` nel request-target: hyper lo toglie, quindi non compare nel
    `detail` del 404 (`No calibration API endpoint matches GET /x.` invece di
    `/x#frag.`). I browser non mandano mai il fragment.
  - accettati come validi, dove Node da' 400: `Content-Length` ripetuto con lo
    stesso valore, `Content-Length` insieme a `Transfer-Encoding: chunked`
    (vale il chunked, RFC 9112; nginx davanti rifiuta queste richieste), righe
    terminate solo da LF.
  - piu' di 100 header: 431 (Node ne accetta 2000).
  - le risposte 400/431 generate dal parser hanno `content-length: 0` (Node non
    lo manda).
  - un client che chiude prima di aver mandato tutto il body riceve un 400
    `Invalid JSON request` (Node non risponde).
  - header di trasporto: nomi in minuscolo, niente `Connection: keep-alive` /
    `Keep-Alive: timeout=5`; keep-alive inattivo e attesa degli header 10 s
    (Node 5 s e 60 s).
  - Come Node invece: byte non ASCII nel request-target → 400 (hyper li
    accetterebbe: controllo aggiunto), metodi sconosciuti o minuscoli → 400,
    HTTP/1.1 senza Host → 400.
- **Charset utf-7** (`application/json; charset=utf-7`): 415
  `unsupported_media_type`. Node lo decodifica con iconv-lite (con regole che
  dipendono da come arrivano i pezzi del body). utf-8, utf-16 (con
  l'euristica di iconv-lite senza BOM), utf-16le/be, utf-32* sono gestiti come
  in Node.
- **Brotli** (`Content-Encoding: br`): 415. Node lo decomprime; servirebbe un
  decoder Brotli (una crate grossa) per un formato che nessun browser usa per
  comprimere i body delle richieste (`CompressionStream` non ha `br`). gzip e
  deflate funzionano come in Node (piu' membri, zeri di riempimento, CRC).
- **Body compresso oltre limite + 64 KiB** → 413 anche se il decompresso
  starebbe nel limite (body-parser limita solo il decompresso): senza tetto
  chiunque potrebbe far leggere megabyte prima del rifiuto.
- **Scrittura JSONL a meta'** (disco pieno, quota): il file torna alla
  dimensione di prima (`set_len`), cosi' non resta una riga spezzata che
  incollerebbe la successiva. Node lascia il pezzo scritto. Stesso 500.
- **Attesa degli header 10 s, 1024 connessioni contemporanee** (dopo la
  revisione di sicurezza; oltre, le nuove aspettano nel backlog).
- **Body scartato con un tetto.** Prima di una risposta d'errore il resto del
  body si legge e si butta (come Node), ma al massimo 8 MiB o 30 s. Sulle
  tracce (`/v2/traces`) Node risponde subito e scarta dopo; il Rust prima
  scarta. Il posto fra i corpi in lettura e' gia' libero in entrambi.
- **Tracce, connessione caduta a meta'**: come sopra, 400 che nessuno legge.
- **Contratto compilato all'avvio.** Una parola chiave non gestita, un `$ref`
  non risolvibile o un `pattern` fuori dal sottoinsieme supportato (`^`, `$`,
  classi, quantificatori) fermano l'avvio. In Node lanciano alla prima
  richiesta che visita quel nodo (500). Con il contratto attuale non succede
  (test e banco).
- **JSON annidato oltre qualche migliaio di livelli dentro un campo
  `uniqueItems`**: Node finisce in `RangeError` di `JSON.stringify` (500), il
  Rust lo confronta senza ricorsione e risponde con l'esito della validazione.
- **SIGTERM/SIGINT**: chiusura pulita (le richieste in corso finiscono, al
  massimo 1,5 s; pm2 aspetta 1,6 s), nessuna riga di log come in Node. Node
  esce subito.
- **`HOST`**: variabile nuova (default `127.0.0.1`, il valore fisso di
  server.js). **`PORT`** deve essere un numero (Node accetterebbe un percorso
  di socket Unix).
- **Log**: i messaggi degli errori di sistema riproducono quelli di Node per i
  codici comuni (`ENOENT`, `EACCES`, `EISDIR`, `ENOTDIR`, `ENOSPC`, `EROFS`,
  …); per gli altri il testo di Rust. Nella route di test `/__test/throw-500`
  lo "stack" e' `Error: <messaggio>\n    at /__test/throw-500` (in Node lo stack
  di V8); la parte del messaggio, sanificata, e' identica.
- **`uptime` di `/health`**: secondi dall'avvio del binario (in Node dall'avvio
  del processo, che include il caricamento dei moduli).
- **Codici `SC-…`**: 40 bit da `/dev/urandom` come `crypto.randomBytes(5)`; se
  il kernel non li fornisce si risponde 500 invece di usare un generatore
  prevedibile.
