# Banco di parità Node / Rust per calib-telemetry

Strumento di test (non gira in produzione). Avvia il servizio Node di
riferimento (`server/calib-telemetry/server.js`, la specifica: non si tocca) e
un secondo server con la **stessa configurazione di prova**, manda a entrambi lo
stesso catalogo di richieste e confronta risposte, stato su disco e log.
Solo moduli built-in di Node 22: nessun `npm install` (le dipendenze di Express
sono quelle già in `server/calib-telemetry/node_modules`). I builder del browser
(`js/telemetry-v2.js`, `js/diag/recorder.js`) si importano dal repo per costruire
i payload "più grandi", come fanno i test del servizio.

```sh
cd server/calib-telemetry-rs
node tools/parity/run.mjs                                   # Node (A) contro Node (B): deve dare tutto PASS
node tools/parity/run.mjs --rust target/release/calib-telemetry-rs   # Node (A) contro Rust (B)
```

Exit 0 solo se tutti i casi sono PASS; 1 se c'è almeno una DIFF o un errore del
banco; 2 per errori d'uso. Durata Node contro Node: circa 40-50 s.

## Opzioni

| Opzione | Effetto |
|---|---|
| `--rust <bin>` | binario Rust da confrontare (senza: seconda istanza di Node) |
| `--only <regex>` | solo i casi il cui id (o profilo) corrisponde: `--only '^xff/'` |
| `--profile a,b` | solo questi profili (vedi `--list`) |
| `--list` | elenca profili e casi (con la gravità) |
| `--show <regex>` | stampa la risposta normalizzata di A per ogni passo dei casi scelti: serve a vedere cosa fa Node |
| `-v` | dettagli anche per i casi PASS |
| `--logs` | coda dei log del server B per i profili con DIFF |
| `--json <file>` | scrive il risultato completo (per caso, con le differenze) in JSON |
| `--keep` | non cancella la cartella temporanea (sandbox ispezionabili) |
| `--tmp <dir>` | base dei file temporanei (anche `PARITY_TMP`; default `$TMPDIR`) |
| `--max-lines <n>` / `--full` | righe di differenza stampate per caso |
| `--no-slow` | salta i casi lenti (file sparsi da 50 e 200 MiB) |

## Come funziona

* **Sandbox per profilo e per implementazione**: `<tmp>/<profilo>/<node|rust>/`
  con `home/` (`HOME` del processo) e `data/` (`sessions.jsonl`,
  `events-v2.jsonl`, `diagnostics/`). `data/` **non esiste** all'avvio (primo
  deploy): la crea il server. Il processo gira con ambiente minimo: `PATH`,
  `HOME`, `TZ=UTC`, `PORT` (libera, scelta con un server temporaneo su
  127.0.0.1), `DATA_PATH`, `DATA_V2_PATH`, `DIAG_DIR` (tranne nel profilo
  `defaultdiag`) più le variabili del profilo. Node parte con
  `node server.js` (cwd `server/calib-telemetry`), il Rust con `cwd` = sandbox.
  Il banco aspetta `GET /api/calib/health` = 200 prima di cominciare.
* A e B girano **uno alla volta**, in sequenza, con gli stessi passi. Un server
  per profilo e per implementazione; i casi che hanno bisogno di file
  pre-popolati o dell'avvio (pulizia a 180 giorni, quote ricostruite dai
  `mtime`) usano `c.reboot({ reset, seed })`: stop, preparazione dei file, avvio.
* Client HTTP a livello di socket (`lib/client.mjs`, `node:net`): byte esatti
  (header ripetuti, `Content-Length` sbagliati o assenti, chunked con estensioni
  e trailer, metodi qualsiasi, forma assoluta dell'URL, HTTP/1.0). Una
  connessione per richiesta (`Connection: close`) salvo `general/keep-alive`.
* Ogni caso ha un IP `X-Forwarded-For` nuovo a ogni richiesta (i bucket del rate
  limit non si contaminano) salvo quando il caso fissa l'IP; il profilo `xff`
  riavvia il server per le chiavi fisse (`127.0.0.1`, `::1`, assenza di header).
* Ogni caso termina con due passi automatici:
  * **`disco`**: `sessions.jsonl` e `events-v2.jsonl` (contenuto byte per byte,
    cancellati a inizio caso), esistenza e modo di `data/` e `diagnostics/`, elenco di `data/`,
    e la differenza di `diagnostics/` rispetto a inizio caso (file nuovi con
    nome normalizzato, modo, dimensione, contenuto, `mtime`/`atime` come
    scostamento in giorni dalla mezzanotte UTC; file tolti).
  * **`log`**: righe di stdout e di stderr (separate) che contengono
    `[calib-telemetry]` o `[unhandled]`, senza timestamp iniziale, con i
    percorsi della sandbox sostituiti.

## Confronto e normalizzazione (cosa si ignora e cosa no)

Per ogni passo: status, header, corpo.

* **Header**: nomi in minuscolo, ordine fra nomi irrilevante, valori ripetuti
  in ordine. **Ignorati**: `Content-Length: 0` presente solo in B su un 400/431
  senza corpo (errore del parser HTTP: hyper lo scrive, llhttp no), `Date`, `Connection`, `Keep-Alive`,
  `Transfer-Encoding`. `RateLimit` (solo il parametro `t=`), `RateLimit-Reset` e
  `Retry-After` hanno tolleranza ±1 s. `ETag` e `Content-Length` si ignorano
  **solo** nei passi dove il corpo è normalizzato per valori casuali o
  temporali: codice `SC-…`, `uptime` di `/health`, "Wait N seconds" dei 429.
* **Corpo**: uguale byte per byte, salvo le normalizzazioni dichiarate:
  `SC-[A-Z2-7]{8}` → `<code#N>` (N = ordine di apparizione nel caso, usato
  anche nei nomi dei file su disco; norm `code`), `"uptime":<num>` → `<uptime>`
  (automatico su `GET /health`), "Wait N seconds" → `<n>` (controllando che N
  sia uguale al `Retry-After` della stessa risposta).
* **507 giornaliero**: `Retry-After` è "fino alla mezzanotte UTC", un istante
  assoluto, mentre A e B girano in momenti diversi: si verifica che
  `ora + Retry-After` cada sulla prossima mezzanotte UTC (±2,5 s) e si
  confronta `<fino a mezzanotte UTC>`.
* **`sessions.jsonl`**: `"receivedAt":"<iso>"` → `<ts>`, con verifica a parte
  (formato ISO con millisecondi, giorno di oggi, entro la finestra del caso).
  **`events-v2.jsonl`** e report: `"receivedDay"` deve essere la data UTC di
  oggi → `<today>`.
* Se manca meno di 4 minuti alla mezzanotte UTC, il banco aspetta il cambio di
  giorno prima di cominciare (`receivedDay`, `mtime` e quote ne dipendono).

## Profili (`lib/sandbox.mjs`)

`prod` (default, `NODE_ENV=production`), `test` (monta `/__test/throw-500`),
`quota` (come `calib-diagnostics-quota.test.js`), `diagwide` (come prod senza le
quote giornaliere: molti report validi in fila), `defaultdiag` (senza
`DIAG_DIR`), `xff`, `fresh` (`data/` assente: modi delle cartelle create dal
server), `fserr` (`data/` che è un file, `sessions.jsonl` che è una directory,
cartella in sola lettura), `seeded` (`diagnostics/` 0755 pre-popolata: report
oltre 180 giorni, 644, estranei, symlink, sottocartelle, nomi quasi giusti),
`seededdir` (una directory vecchia chiamata come un report), `envnum` e
`envbad` (variabili numeriche esotiche o non valide: `Number()` di JS).

`traces` e `tracesquota` provano `POST /api/calib/v2/traces`: il primo con le quote
vere (fixture, mutazioni, 1.600 corpi casuali ripetibili dal seme, code spezzate),
il secondo con quote piccole e `TRACES_DIR` esplicita. I file `*.sctp` entrano nella
vista del disco con nome relativo a oggi, modo, dimensione e impronta.

## Gravità

I casi con `severity: 'bassa'` (marcati `[gravita bassa]`) dipendono da dettagli
accidentali: parser HTTP di Node (llhttp: `Content-Length` doppi, chunk
invalidi, 431, forma assoluta), decodifiche esotiche di body-parser/iconv-lite
(`utf-7`, `utf-16` senza BOM, `br`, `zstd`), forme IP esotiche di ipaddr.js,
messaggi di sistema nei log, nidificazione profondissima del JSON. Una DIFF lì
va letta e decisa (replicare o dichiarare la deviazione), non è per forza un
difetto del Rust. Nei casi `fserr` il testo dopo `error:` nei log (messaggi
`ENOTDIR: not a directory, stat '…'`) non si confronta.

## Comportamenti curiosi di Node registrati come specifica

Il banco prende Node com'è. Un Rust "più corretto" risulta DIFF.

* **Percorsi (Express 5 / router 2)**: senza distinzione di maiuscole
  (`/API/CALIB/V1/SESSIONS` funziona), slash finale ok, query ignorata; ma
  `//api/…`, `/api/calib//health`, `%68ealth`, `…/sessions;x=1` e `/api/calibration`
  non corrispondono (404; fuori da `/api/calib` è HTML di finalhandler). Il
  prefisso `/api/calib` vale per `/api/calib`, `/api/calib/…` e `/api/CALIB`.
* **Messaggio del 413** (`4 KB`/`8 KB`/`512 KB`) scelto dal percorso con
  `startsWith` sensibile alle maiuscole, non dal parser che ha rifiutato:
  `/api/calib/v2/foo` e `/api/calib/v2/eventsX` con 9000 byte dicono `4 KB` (il
  parser era quello globale da 8 KB), `/api/calib/v2/diagnosticsX` dice
  `512 KB`, `/API/CALIB/V2/EVENTS` (parser da 4 KB montato) dice `8 KB`.
* **OPTIONS**: `/health` → 200 `Allow: GET, HEAD` con corpo `GET, HEAD` in
  `text/plain`; `/api/calib/health` → 404 problem (il catch-all `/api/calib`
  risponde prima dell'OPTIONS automatico); `/x` → 404 HTML; sotto
  `/api/calib/v1` e `/api/calib/v2` → 204 anche per percorsi inesistenti.
* **Byte non ASCII nell'URL** (anche nella query): Node 22 risponde 400 senza
  corpo; percent-encoded sì: `encodeurl` li lascia, ma codifica `%` non seguito
  da due cifre (`/100%` → `Cannot GET /100%25`), `<`, `>`, `{`, `}`, `` ` ``,
  `"` (poi `escapeHtml`: `'` → `&#39;`, `&` → `&amp;`).
* **Chiavi numeriche**: `Object.keys` le mette prima, in ordine crescente, poi le
  altre in ordine di inserimento: `{"zzz":1,"10":2,"2":3}` → `Unknown field: 2`.
  Chiavi duplicate: vince l'ultimo valore, posizione della prima.
  `\ud800` spaiato nella stringa resta `\ud800` nel JSONL.
* **Body vuoto** con `Content-Length: 0` → `req.body = {}` (400 di validazione,
  non "Body must be a JSON object"); senza `Content-Length` né `Transfer-Encoding`
  → 415. Con `Content-Encoding: gzip` e corpo vuoto → 400 JSON non valido.
* **Content-Encoding**: il limite si applica al corpo decompresso (bomba gzip da
  20 MB → 413); gzip con zeri in coda e con più membri passa, con testo in coda
  → 400; `deflate` con spazzatura in coda passa; `x-gzip`, liste (`gzip, identity`)
  e `zstd` → 415; `br` è accettato.
* **charset**: `utf-16`/`utf-16le`/`utf-16be` con o senza BOM (euristica di
  iconv-lite), `utf-7` e `utf-32le` (con corpo in quella codifica) passano; `utf8`, `utf-8x`, `'utf-8'` (apici
  singoli), `iso-8859-1`, `us-ascii` → 415; `charset` vuoto o senza valore è ok.
  Con due header `Content-Type` vale il primo.
* **X-Forwarded-For** (`trust proxy` = loopback, più le reti di Cloudflare nella
  sola posizione subito dopo nginx; proxy-addr + ipaddr.js 1.9.1):
  la chiave è la stringa grezza dell'ultimo indirizzo non loopback; se sono tutti
  loopback vale il primo (più a sinistra). `127.0.0.1` e `::1` sono chiavi
  diverse; `::ffff:127.0.0.1`, `[::1]`, `0:0:0:0:0:0:0:1` pure; `2130706433`,
  `0x7f.0.0.1`, `0177.0.0.1`, `127.1` **non** sono loopback (sono testo). Gli
  spazi si tagliano, i tab no; una voce vuota in coda si ignora; l'header
  ripetuto equivale a `a, b`; `Forwarded`, `X-Real-IP`, `CF-Connecting-IP` si
  ignorano; senza header la chiave è `127.0.0.1`.
* **`/health`**: il conteggio righe usa `trim()` di JS: BOM (U+FEFF), NBSP
  (U+00A0), U+2028, U+3000 sono spazi (riga non contata); U+0085 (NEL), U+180E e
  U+200B no (riga contata); byte non UTF-8 diventano U+FFFD (riga contata).
* **Cartelle**: `mkdirSync(recursive, mode 0o700)` crea con `0700` anche i livelli
  intermedi: se `data/` non c'è, il primo report la crea 0700 (v1/v2 la creano 0755).
  `ensureDir` riporta a 0700 qualunque modo (anche 0000 e 0500).
* **Pulizia all'avvio**: l'età è `now - mtime > 180 giorni` con `mtime` alla
  mezzanotte UTC del giorno di ricezione, quindi un file "di 180 giorni fa"
  (mezzanotte) è già da cancellare. Una directory vecchia chiamata come un
  report fa fallire `unlink` e interrompe la scansione (totali a zero, riga
  `diagnostics cleanup error: …` nel log).
* **Variabili numeriche**: `Number(x) || default`: `" 4 "`, `"0x2"`, `"1e1"` sono
  validi, `"abc"`, `"0"`, `""` ricadono sul default, `"Infinity"` è un tetto infinito.
* Il 429 del tetto per IP sulle 24 ore ha `Retry-After` oltre le 3600; il 507 del
  giorno non porta header `RateLimit` (il controllo gira prima del bucket).

## Aggiungere un caso

Un file in `cases/` esporta `cases()` con elementi `def(id, profilo, descrizione, async (c) => {...}, { severity, slow, logMode })`
e va aggiunto a `cases/index.mjs`. In `c`: `c.req(label, spec, opts)` registra un
passo (`spec`: `method`, `target` string o Buffer, `headers` array di coppie,
`body`, `chunks`, `contentLength`, `version`, `host`, `raw`, `ip`/`xff`, `origin`);
`c.post(label, target, body, { headers, ip, norm })`, `c.get`, `c.burst`,
`c.parallel`, `c.seq` (keep-alive/pipeline), `c.probe` (richiesta non registrata),
`c.note(label, valore)`, `c.reboot({ reset, seed })`, `c.sb.*` (file della sandbox:
`write`, `truncate`, `mkdir`, `chmod`, `seedReport`, `symlink`). Gli id sono unici.

## Limiti noti

* A e B girano in momenti diversi: i valori che dipendono dall'ora si confrontano
  con tolleranza (±1 s) o in forma assoluta (mezzanotte UTC), non esattamente.
* Un 413 su corpi molto grandi può perdere la risposta se il server chiude con
  dati non letti (RST): nei casi da 512 KB+ non è mai capitato, ma resta una
  possibile fonte di `senza risposta`.
* I casi `fserr` richiedono di non essere root (con root si saltano con una nota).
* Non si testa `SIGTERM`/uscita pulita né il timer quotidiano (24 h): la
  scansione si esercita con il riavvio.
