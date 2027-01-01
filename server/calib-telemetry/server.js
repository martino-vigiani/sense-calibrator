'use strict';

const express = require('express');
const ipaddr = require('ipaddr.js');
const fs = require('fs');
const path = require('path');

const app = express();
// Davanti c'è nginx (loopback) e davanti a nginx Cloudflare: senza i suoi
// indirizzi la chiave dei limiti sarebbe il nodo di Cloudflare, comune a molti
// visitatori. Ci si fida di Cloudflare solo subito dopo nginx (i === 1): ciò che
// sta più a sinistra lo scrive il client. Elenco: https://www.cloudflare.com/ips/
// (una rete mancante fa solo tornare alla chiave del nodo).
const CLOUDFLARE = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
  '2a06:98c0::/29', '2c0f:f248::/32',
].map(cidr => ipaddr.parseCIDR(cidr));
function isCloudflare(address) {
  if (!ipaddr.isValid(address)) return false;
  const ip = ipaddr.process(address);
  return CLOUDFLARE.some(([net, bits]) => net.kind() === ip.kind() && ip.match(net, bits));
}
app.set('trust proxy', 'loopback');
const isLoopback = app.get('trust proxy fn');
app.set('trust proxy', (address, i) => isLoopback(address, i) || (i === 1 && isCloudflare(address)));
app.disable('x-powered-by');

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// Config
const PORT = process.env.PORT || 3040;
const DATA_PATH = process.env.DATA_PATH || '/var/lib/calib-telemetry/sessions.jsonl';
const DATA_SIZE_LIMIT = 50 * 1024 * 1024; // 50 MB
// v2: eventi tipizzati in un file separato, stessa semantica append-only e
// stesso tetto. Il file v1 resta com'è, per il report v1 e le pagine in cache.
const DATA_V2_PATH = process.env.DATA_V2_PATH || '/var/lib/calib-telemetry/events-v2.jsonl';
const DATA_V2_SIZE_LIMIT = 50 * 1024 * 1024; // 50 MB
const V2_BODY_LIMIT = '4kb';
// Report diagnostici: un file per report in una cartella propria, accanto ai
// JSONL (default /var/lib/calib-telemetry/diagnostics). Corpo fino a 512 KB
// (nginx davanti accetta fino a 1 MB), tetto totale della cartella 200 MB e
// 10.000 file, conservazione 180 giorni. Più una quota globale al giorno (UTC):
// la quota per IP da sola lascia a un solo indirizzo riempire il tetto in meno
// di una settimana, e poi l'endpoint resta chiuso per mesi. Con 10 MB al giorno
// servono almeno 20 giorni, e il log avvisa all'80%.
const DIAG_DIR = process.env.DIAG_DIR || path.join(path.dirname(DATA_V2_PATH), 'diagnostics');
const DIAG_BODY_LIMIT = '512kb';
const DIAG_DIR_LIMIT = Number(process.env.DIAG_DIR_LIMIT) || 200 * 1024 * 1024; // 200 MB
const DIAG_MAX_FILES = Number(process.env.DIAG_MAX_FILES) || 10_000;
const DIAG_DAILY_MAX_REPORTS = Number(process.env.DIAG_DAILY_MAX_REPORTS) || 50;
const DIAG_DAILY_MAX_BYTES = Number(process.env.DIAG_DAILY_MAX_BYTES) || 10 * 1024 * 1024; // 10 MB
const DIAG_WARN_RATIO = 0.8;
const DIAG_MAX_AGE_DAYS = 180;
// Tracce grezze (docs/raw-traces.md): un file al giorno in una cartella
// propria. MB e GB decimali, come il tetto del corpo (1.000.000 byte).
const TRACES_DIR = process.env.TRACES_DIR || path.join(path.dirname(DATA_V2_PATH), 'traces');
const TRACES_DIR_LIMIT = Number(process.env.TRACES_DIR_LIMIT) || 12e9;
const TRACES_DAILY_MAX_BYTES = Number(process.env.TRACES_DAILY_MAX_BYTES) || 100e6;
const TRACES_IP_MINUTE_MAX = Number(process.env.TRACES_IP_MINUTE_MAX) || 20;
const TRACES_IP_DAY_MAX = Number(process.env.TRACES_IP_DAY_MAX) || 80;
const TRACES_IP_DAY_MAX_BYTES = Number(process.env.TRACES_IP_DAY_MAX_BYTES) || 15e6;
const TRACES_MAX_AGE_DAYS = 365;
// Corpi letti insieme: il tetto alla memoria che chiunque può far occupare.
const TRACES_MAX_READING = Number(process.env.TRACES_MAX_READING) || 16;
// Di questi, quanti dallo stesso indirizzo: uno solo non occupa tutti i posti.
const TRACES_IP_MAX_READING = Number(process.env.TRACES_IP_MAX_READING) || 3;
const TRACES_BODY_TIMEOUT_MS = Number(process.env.TRACES_BODY_TIMEOUT_MS) || 60_000;

const { validateEventV2 } = require('./events-v2');
const {
  DAY_MS, dayStartMs, validateDiagnostics, reportRecord, saveReport, scanReports,
} = require('./diagnostics');
const { BODY_MAX: TRACE_BODY_MAX, validateTracePart, readBody, discardBody, createTraceStore } = require('./traces');

// CORS
const ALLOWED_ORIGINS = new Set([
  'https://martino-vigiani.github.io',
  'http://localhost:8741',
  'http://127.0.0.1:8741',
]);

function corsHeaders(res, origin) {
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'RateLimit-Policy, RateLimit, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After',
  );
  res.setHeader('Vary', 'Origin');
}

app.use('/api/calib/v1', (req, res, next) => {
  const origin = req.headers['origin'];
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    corsHeaders(res, origin);
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

// v2: stesse origini e stessi header CORS di v1.
app.use('/api/calib/v2', (req, res, next) => {
  const origin = req.headers['origin'];
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    corsHeaders(res, origin);
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

// Rate limit: in-memory per-IP, 10 POST/min
const postRateLimit = new Map();
const POST_RATE_WINDOW_MS = 60 * 1000;
const POST_RATE_MAX = 10;
const RATE_LIMIT_MAX_KEYS = 50_000;
const RATE_LIMIT_POLICY = 'calibration-submissions';

function capMap(map) { if (map.size > RATE_LIMIT_MAX_KEYS) map.clear(); }

function getClientIp(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function checkPostRateLimit(ip) {
  capMap(postRateLimit);
  const now = Date.now();
  const hits = (postRateLimit.get(ip) || []).filter(ts => now - ts < POST_RATE_WINDOW_MS);
  const resetSeconds = hits.length === 0
    ? Math.ceil(POST_RATE_WINDOW_MS / 1000)
    : Math.max(1, Math.ceil((hits[0] + POST_RATE_WINDOW_MS - now) / 1000));
  if (hits.length >= POST_RATE_MAX) {
    return { allowed: false, remaining: 0, resetSeconds };
  }
  hits.push(now);
  postRateLimit.set(ip, hits);
  return {
    allowed: true,
    remaining: POST_RATE_MAX - hits.length,
    resetSeconds,
  };
}

function setRateLimitHeaders(res, state) {
  res.setHeader(
    'RateLimit-Policy',
    `"${RATE_LIMIT_POLICY}";q=${POST_RATE_MAX};w=${POST_RATE_WINDOW_MS / 1000}`,
  );
  res.setHeader(
    'RateLimit',
    `"${RATE_LIMIT_POLICY}";r=${state.remaining};t=${state.resetSeconds}`,
  );
  // Compatibility aliases used by clients built against earlier drafts.
  res.setHeader('RateLimit-Limit', String(POST_RATE_MAX));
  res.setHeader('RateLimit-Remaining', String(state.remaining));
  res.setHeader('RateLimit-Reset', String(state.resetSeconds));
}

function sendProblem(res, { status, code, title, detail, resolution }) {
  return res
    .status(status)
    .type('application/problem+json')
    .json({
      type: `https://subralabs.com/developers.html#${code}`,
      title,
      status,
      detail,
      code,
      resolution,
      // Kept so the existing Sense-Calibrator client remains compatible.
      error: detail,
    });
}

function sendUnsupportedMediaProblem(res) {
  return sendProblem(res, {
    status: 415,
    code: 'unsupported_media_type',
    title: 'Unsupported request encoding',
    detail: 'The request body uses a content type, charset, or content encoding that this endpoint does not support.',
    resolution: 'Send uncompressed application/json encoded as UTF-8.',
  });
}

// Apply the submission quota before parsing JSON. This makes malformed and
// oversized requests visible to clients through the same rate-limit contract,
// and prevents invalid bodies from bypassing the abuse control.
app.use('/api/calib/v1/sessions', (req, res, next) => {
  if (req.method !== 'POST') return next();

  const rateLimit = checkPostRateLimit(getClientIp(req));
  req.calibrationRateLimit = rateLimit;
  setRateLimitHeaders(res, rateLimit);
  if (rateLimit.allowed) return next();

  res.setHeader('Retry-After', String(rateLimit.resetSeconds));
  return sendProblem(res, {
    status: 429,
    code: 'rate_limit_exceeded',
    title: 'Submission rate limit exceeded',
    detail: 'No more than 10 calibration sessions can be submitted per IP address each minute.',
    resolution: `Wait ${rateLimit.resetSeconds} seconds before retrying.`,
  });
});

app.use('/api/calib/v1/sessions', (req, res, next) => {
  if (req.method === 'POST' && !req.is('application/json')) {
    return sendUnsupportedMediaProblem(res);
  }
  next();
});

// --- v2: POST /api/calib/v2/events ---
//
// Stesso meccanismo di v1 (quota per IP in memoria, applicata PRIMA del parse
// del JSON, header RateLimit, 429 con Retry-After) su un bucket separato: gli
// eventi sono più piccoli e più numerosi di una sessione v1 (la pagina ne
// manda al massimo 60 per caricamento, in fila, e una coda di al più 24 dopo
// "Keep sharing"), e non devono consumare la quota di v1 né esserne consumati.
const eventRateLimit = new Map();
const EVENT_RATE_WINDOW_MS = 60 * 1000;
const EVENT_RATE_MAX = 30;
const EVENT_RATE_LIMIT_POLICY = 'calibration-events';

function checkEventRateLimit(ip) {
  capMap(eventRateLimit);
  const now = Date.now();
  const hits = (eventRateLimit.get(ip) || []).filter(ts => now - ts < EVENT_RATE_WINDOW_MS);
  const resetSeconds = hits.length === 0
    ? Math.ceil(EVENT_RATE_WINDOW_MS / 1000)
    : Math.max(1, Math.ceil((hits[0] + EVENT_RATE_WINDOW_MS - now) / 1000));
  if (hits.length >= EVENT_RATE_MAX) {
    return { allowed: false, remaining: 0, resetSeconds };
  }
  hits.push(now);
  eventRateLimit.set(ip, hits);
  return { allowed: true, remaining: EVENT_RATE_MAX - hits.length, resetSeconds };
}

function setEventRateLimitHeaders(res, state) {
  res.setHeader(
    'RateLimit-Policy',
    `"${EVENT_RATE_LIMIT_POLICY}";q=${EVENT_RATE_MAX};w=${EVENT_RATE_WINDOW_MS / 1000}`,
  );
  res.setHeader('RateLimit', `"${EVENT_RATE_LIMIT_POLICY}";r=${state.remaining};t=${state.resetSeconds}`);
  res.setHeader('RateLimit-Limit', String(EVENT_RATE_MAX));
  res.setHeader('RateLimit-Remaining', String(state.remaining));
  res.setHeader('RateLimit-Reset', String(state.resetSeconds));
}

app.use('/api/calib/v2/events', (req, res, next) => {
  if (req.method !== 'POST') return next();
  const rateLimit = checkEventRateLimit(getClientIp(req));
  setEventRateLimitHeaders(res, rateLimit);
  if (rateLimit.allowed) return next();
  res.setHeader('Retry-After', String(rateLimit.resetSeconds));
  return sendProblem(res, {
    status: 429,
    code: 'rate_limit_exceeded',
    title: 'Submission rate limit exceeded',
    detail: `No more than ${EVENT_RATE_MAX} calibration events can be submitted per IP address each minute.`,
    resolution: `Wait ${rateLimit.resetSeconds} seconds before retrying.`,
  });
});

app.use('/api/calib/v2/events', (req, res, next) => {
  if (req.method === 'POST' && !req.is('application/json')) {
    return sendUnsupportedMediaProblem(res);
  }
  next();
});

// Parser v2 prima di quello globale: limite più stretto (un evento v2 sta
// sotto 1 KB). Il parser globale salta un body già letto.
app.use('/api/calib/v2/events', express.json({ limit: V2_BODY_LIMIT }));

// --- v2: POST /api/calib/v2/diagnostics ---
//
// Un report diagnostico per richiesta, mandato solo quando l'utente lo
// conferma. Stesso meccanismo delle altre quote (in memoria, prima del parse,
// header RateLimit, 429 con Retry-After) su un bucket suo, stretto: 3 report
// per IP all'ora. Parser dedicato da 512 KB; quello globale resta a 8 KB.
const diagRateLimit = new Map();
const DIAG_RATE_WINDOW_MS = 60 * 60 * 1000;
const DIAG_RATE_MAX = 3;
// Tetto per IP sulle 24 ore: senza, un solo indirizzo a 3 l'ora esaurisce in
// meno di un giorno la quota globale (DIAG_DAILY_MAX_REPORTS) e blocca gli
// invii di tutti fino a mezzanotte UTC.
const DIAG_IP_DAY_WINDOW_MS = 24 * 60 * 60 * 1000;
const DIAG_IP_DAY_MAX = Number(process.env.DIAG_IP_DAY_MAX) || 6;
const DIAG_RATE_LIMIT_POLICY = 'calibration-diagnostics';

function checkDiagRateLimit(ip) {
  capMap(diagRateLimit);
  const now = Date.now();
  const day = (diagRateLimit.get(ip) || []).filter(ts => now - ts < DIAG_IP_DAY_WINDOW_MS);
  const hits = day.filter(ts => now - ts < DIAG_RATE_WINDOW_MS);
  const resetSeconds = hits.length === 0
    ? Math.ceil(DIAG_RATE_WINDOW_MS / 1000)
    : Math.max(1, Math.ceil((hits[0] + DIAG_RATE_WINDOW_MS - now) / 1000));
  if (day.length >= DIAG_IP_DAY_MAX) {
    diagRateLimit.set(ip, day);
    return { allowed: false, remaining: 0, resetSeconds: Math.max(1, Math.ceil((day[0] + DIAG_IP_DAY_WINDOW_MS - now) / 1000)) };
  }
  if (hits.length >= DIAG_RATE_MAX) {
    diagRateLimit.set(ip, day);
    return { allowed: false, remaining: 0, resetSeconds };
  }
  day.push(now);
  const hitsAfter = day.filter(ts => now - ts < DIAG_RATE_WINDOW_MS);
  diagRateLimit.set(ip, day);
  return { allowed: true, remaining: Math.min(DIAG_RATE_MAX - hitsAfter.length, DIAG_IP_DAY_MAX - day.length), resetSeconds };
}

function setDiagRateLimitHeaders(res, state) {
  res.setHeader(
    'RateLimit-Policy',
    `"${DIAG_RATE_LIMIT_POLICY}";q=${DIAG_RATE_MAX};w=${DIAG_RATE_WINDOW_MS / 1000}`,
  );
  res.setHeader('RateLimit', `"${DIAG_RATE_LIMIT_POLICY}";r=${state.remaining};t=${state.resetSeconds}`);
  res.setHeader('RateLimit-Limit', String(DIAG_RATE_MAX));
  res.setHeader('RateLimit-Remaining', String(state.remaining));
  res.setHeader('RateLimit-Reset', String(state.resetSeconds));
}

// Totali della cartella in memoria: calcolati all'avvio e dalla pulizia
// quotidiana (una passata sulla cartella), aggiornati a ogni salvataggio. Il
// conteggio del giorno riparte a mezzanotte UTC e, dopo un riavvio, si
// ricostruisce dai file: il loro mtime è la mezzanotte del giorno di ricezione.
const diagStore = { bytes: 0, count: 0, day: 0, dayCount: 0, dayBytes: 0, warned: false };

function rollDiagDay(now) {
  const day = dayStartMs(now);
  if (day !== diagStore.day) {
    diagStore.day = day;
    diagStore.dayCount = 0;
    diagStore.dayBytes = 0;
  }
}

function warnDiagUsage() {
  const high = diagStore.bytes >= DIAG_DIR_LIMIT * DIAG_WARN_RATIO
    || diagStore.count >= DIAG_MAX_FILES * DIAG_WARN_RATIO;
  if (high && !diagStore.warned) {
    const mb = n => (n / (1024 * 1024)).toFixed(1);
    console.warn(`[calib-telemetry] diagnostics store above ${DIAG_WARN_RATIO * 100}% of its cap: `
      + `${mb(diagStore.bytes)} of ${mb(DIAG_DIR_LIMIT)} MB, ${diagStore.count} of ${DIAG_MAX_FILES} files`);
  }
  diagStore.warned = high;
}

// 507 se la cartella è al tetto o la quota di oggi è finita (`bytes` = il
// record da scrivere, 0 prima del parse); la quota del giorno porta
// Retry-After fino a mezzanotte UTC, il tetto no (si libera solo con la
// pulizia). Ritorna la risposta mandata, o null se c'è posto.
function diagCapacityProblem(res, now, bytes = 0) {
  rollDiagDay(now);
  if (diagStore.bytes + bytes > DIAG_DIR_LIMIT || diagStore.count >= DIAG_MAX_FILES) {
    return sendProblem(res, {
      status: 507,
      code: 'storage_capacity_reached',
      title: 'Diagnostic storage capacity reached',
      detail: 'The diagnostic report store is temporarily at its configured capacity.',
      resolution: 'Do not retry automatically. Download the report and attach it to the issue instead.',
    });
  }
  if (diagStore.dayCount >= DIAG_DAILY_MAX_REPORTS || diagStore.dayBytes + bytes > DIAG_DAILY_MAX_BYTES) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((diagStore.day + DAY_MS - now) / 1000))));
    return sendProblem(res, {
      status: 507,
      code: 'storage_capacity_reached',
      title: 'Diagnostic storage capacity reached',
      detail: 'The diagnostic report store has reached its daily capacity.',
      resolution: 'Do not retry automatically. Download the report and attach it to the issue instead, or send it after midnight UTC.',
    });
  }
  return null;
}

// Prima della quota per IP e del parse: con la cartella o la giornata già
// piene non si consuma la quota della persona né si leggono 512 KB.
app.use('/api/calib/v2/diagnostics', (req, res, next) => {
  if (req.method !== 'POST') return next();
  return diagCapacityProblem(res, Date.now()) ?? next();
});

app.use('/api/calib/v2/diagnostics', (req, res, next) => {
  if (req.method !== 'POST') return next();
  const rateLimit = checkDiagRateLimit(getClientIp(req));
  setDiagRateLimitHeaders(res, rateLimit);
  if (rateLimit.allowed) return next();
  res.setHeader('Retry-After', String(rateLimit.resetSeconds));
  return sendProblem(res, {
    status: 429,
    code: 'rate_limit_exceeded',
    title: 'Submission rate limit exceeded',
    detail: `No more than ${DIAG_RATE_MAX} diagnostic reports can be submitted per IP address each hour, and ${DIAG_IP_DAY_MAX} each day.`,
    resolution: `Wait ${rateLimit.resetSeconds} seconds before retrying, or download the report and attach it to the issue.`,
  });
});

app.use('/api/calib/v2/diagnostics', (req, res, next) => {
  if (req.method === 'POST' && !req.is('application/json')) {
    return sendUnsupportedMediaProblem(res);
  }
  next();
});

app.use('/api/calib/v2/diagnostics', express.json({ limit: DIAG_BODY_LIMIT }));

// --- v2: POST /api/calib/v2/traces ---
//
// Una parte binaria di una traccia grezza per richiesta. Ordine dei controlli
// (docs/raw-traces.md, sezione 8): origine, tipo, tetti dell'archivio, quota
// per IP, dimensione, contenuto. Tutto in questa route, prima dei parser JSON.
const traceRateLimit = new Map();
const TRACE_MINUTE_MS = 60 * 1000;
const TRACE_DAY_MS = 24 * 60 * 60 * 1000;
const TRACE_RATE_LIMIT_POLICY = 'calibration-traces';
const traceStore = createTraceStore({
  dir: TRACES_DIR, dirLimit: TRACES_DIR_LIMIT, dailyLimit: TRACES_DAILY_MAX_BYTES, maxAgeDays: TRACES_MAX_AGE_DAYS,
});
let tracesReading = 0;
const tracesReadingByIp = new Map();

// La chiave delle quote per le tracce: un IPv6 vale per il suo /64, che di
// solito è di una sola persona (con l'indirizzo intero una rete di casa ne ha
// quanti ne vuole); un IPv4 scritto come IPv6 (::ffff:a.b.c.d) è un IPv4.
// ipaddr.js è la libreria con cui Express legge già X-Forwarded-For.
function traceIpKey(ip) {
  if (!ipaddr.isValid(ip)) return ip;
  const address = ipaddr.process(ip);
  return address.kind() === 'ipv4'
    ? address.toString()
    : `${address.parts.slice(0, 4).map(part => part.toString(16)).join(':')}::/64`;
}

// Ogni richiesta ammessa conta, anche se poi è rifiutata. I byte si prenotano
// PRIMA di leggere (`reserve`), così richieste contemporanee non superano la
// quota; `entry.bytes` diventa la lunghezza vera quando il corpo è arrivato.
function checkTraceRateLimit(ip, reserve) {
  capMap(traceRateLimit);
  const now = Date.now();
  const day = (traceRateLimit.get(ip) || []).filter(hit => now - hit.ts < TRACE_DAY_MS);
  const minute = day.filter(hit => now - hit.ts < TRACE_MINUTE_MS);
  const wait = (hits, windowMs) => (hits.length === 0
    ? Math.ceil(windowMs / 1000)
    : Math.max(1, Math.ceil((hits[0].ts + windowMs - now) / 1000)));
  const used = day.reduce((sum, hit) => sum + hit.bytes, 0);
  if (day.length >= TRACES_IP_DAY_MAX || used + reserve > TRACES_IP_DAY_MAX_BYTES) {
    return { allowed: false, remaining: 0, resetSeconds: wait(day, TRACE_DAY_MS) };
  }
  if (minute.length >= TRACES_IP_MINUTE_MAX) {
    return { allowed: false, remaining: 0, resetSeconds: wait(minute, TRACE_MINUTE_MS) };
  }
  const entry = { ts: now, bytes: reserve };
  day.push(entry);
  traceRateLimit.set(ip, day);
  return {
    allowed: true,
    remaining: Math.min(TRACES_IP_MINUTE_MAX - minute.length - 1, TRACES_IP_DAY_MAX - day.length),
    resetSeconds: wait(minute, TRACE_MINUTE_MS),
    entry,
  };
}

function setTraceRateLimitHeaders(res, state) {
  res.setHeader('RateLimit-Policy', `"${TRACE_RATE_LIMIT_POLICY}";q=${TRACES_IP_MINUTE_MAX};w=${TRACE_MINUTE_MS / 1000}`);
  res.setHeader('RateLimit', `"${TRACE_RATE_LIMIT_POLICY}";r=${state.remaining};t=${state.resetSeconds}`);
  res.setHeader('RateLimit-Limit', String(TRACES_IP_MINUTE_MAX));
  res.setHeader('RateLimit-Remaining', String(state.remaining));
  res.setHeader('RateLimit-Reset', String(state.resetSeconds));
}

// Un rifiuto prima di aver letto tutto: il resto del corpo si butta prima di
// rispondere, sennò chi sta ancora scrivendo trova la connessione chiusa.
const refuseTrace = async (req, res, problem) => {
  await discardBody(req);
  return sendProblem(res, problem);
};

function sendTraceCapacityProblem(req, res, reason, now) {
  if (reason === 'daily') res.setHeader('Retry-After', String(traceStore.secondsToMidnight(now)));
  return refuseTrace(req, res, {
    status: 507,
    code: 'storage_capacity_reached',
    title: 'Trace storage capacity reached',
    detail: reason === 'daily'
      ? 'The trace store has reached its daily capacity.'
      : 'The trace store is temporarily at its configured capacity.',
    resolution: 'Do not retry automatically. Continue using the calibrator without sending traces.',
  });
}

const sendTraceInvalid = (res, detail) => sendProblem(res, {
  status: 400,
  code: 'invalid_request',
  title: 'Invalid calibration trace',
  detail,
  resolution: 'Correct the request body to match docs/raw-traces.md, then retry.',
});

app.post('/api/calib/v2/traces', async (req, res) => {
  // Senza Origin si accetta, come sugli altri endpoint: un browser lo manda sempre.
  const origin = req.headers.origin;
  if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) {
    return refuseTrace(req, res, {
      status: 403,
      code: 'origin_not_allowed',
      title: 'Origin not allowed',
      detail: 'Traces are accepted only from the calibrator page.',
      resolution: 'Do not retry.',
    });
  }
  const encoding = (req.headers['content-encoding'] || 'identity').toLowerCase();
  if (!req.is('application/octet-stream') || encoding !== 'identity') {
    return refuseTrace(req, res, {
      status: 415,
      code: 'unsupported_media_type',
      title: 'Unsupported request encoding',
      detail: 'A trace part must be sent as application/octet-stream without a content encoding.',
      resolution: 'Send the binary part unchanged as application/octet-stream.',
    });
  }

  // Lunghezza dichiarata, o il massimo se non c'è (chunked).
  const declared = Number(req.headers['content-length'] ?? NaN);
  const reserve = Number.isFinite(declared) ? Math.min(declared, TRACE_BODY_MAX) : TRACE_BODY_MAX;
  const full = traceStore.capacity(Date.now(), Number.isFinite(declared) ? reserve : 0);
  if (full) return sendTraceCapacityProblem(req, res, full, Date.now());

  const ip = traceIpKey(getClientIp(req));
  const rateLimit = checkTraceRateLimit(ip, reserve);
  setTraceRateLimitHeaders(res, rateLimit);
  if (!rateLimit.allowed) {
    res.setHeader('Retry-After', String(rateLimit.resetSeconds));
    return refuseTrace(req, res, {
      status: 429,
      code: 'rate_limit_exceeded',
      title: 'Submission rate limit exceeded',
      detail: `No more than ${TRACES_IP_MINUTE_MAX} trace parts can be submitted per IP address each minute, and ${TRACES_IP_DAY_MAX} parts or ${TRACES_IP_DAY_MAX_BYTES / 1e6} MB each day.`,
      resolution: `Wait ${rateLimit.resetSeconds} seconds before retrying.`,
    });
  }

  const readingFromIp = tracesReadingByIp.get(ip) || 0;
  if (tracesReading >= TRACES_MAX_READING || readingFromIp >= TRACES_IP_MAX_READING) {
    rateLimit.entry.bytes = 0; // non si legge niente
    res.setHeader('Retry-After', '30');
    return refuseTrace(req, res, {
      status: 503,
      code: 'temporarily_busy',
      title: 'Trace service busy',
      detail: 'Too many trace parts are being received at the same time.',
      resolution: 'Retry once after 30 seconds.',
    });
  }
  tracesReading += 1;
  tracesReadingByIp.set(ip, readingFromIp + 1);
  let read;
  try {
    read = await readBody(req, { limit: TRACE_BODY_MAX, timeoutMs: TRACES_BODY_TIMEOUT_MS });
  } finally {
    tracesReading -= 1;
    const left = tracesReadingByIp.get(ip) - 1;
    if (left > 0) tracesReadingByIp.set(ip, left);
    else tracesReadingByIp.delete(ip);
  }
  if (read.error === 'aborted') return undefined; // nessuno a cui rispondere
  if (read.error === 'timeout') {
    res.setHeader('Connection', 'close');
    return sendProblem(res, { // niente scarto: il corpo non arriva
      status: 408,
      code: 'request_timeout',
      title: 'Request timeout',
      detail: 'The trace part was not received in time.',
      resolution: 'Retry once after 30 seconds.',
    });
  }
  if (read.error) {
    return refuseTrace(req, res, {
      status: 413,
      code: 'payload_too_large',
      title: 'Calibration payload too large',
      detail: 'The trace part exceeds the 1,000,000 byte limit.',
      resolution: 'Send traces in parts of at most 12,000 reports.',
    });
  }
  const { body } = read;
  rateLimit.entry.bytes = body.length;

  const invalid = validateTracePart(body);
  if (invalid) return sendTraceInvalid(res, invalid);

  let refused;
  const now = Date.now();
  try {
    refused = traceStore.append(body, now);
  } catch (e) {
    // Solo il codice: la riga di log di una parte non deve dire altro.
    console.error('[calib-telemetry] trace write error:', e.code || e.name);
    if (e.code === 'ENOSPC' || e.code === 'EDQUOT') refused = 'full';
    else {
      return refuseTrace(req, res, {
        status: 500,
        code: 'internal_error',
        title: 'Telemetry service error',
        detail: 'The service could not store the trace part.',
        resolution: 'Do not retry immediately. Continue using the calibrator without telemetry.',
      });
    }
  }
  if (refused) return sendTraceCapacityProblem(req, res, refused, now);
  return res.status(204).end();
});

app.use(express.json({ limit: '8kb' }));

// Periodic cleanup of stale rate-limit entries. Each map keeps the longest
// window its limiter reads: the diagnostics one needs 24 h, or the per-IP day
// cap would be forgotten every 5 minutes.
function pruneRateLimits(now = Date.now()) {
  for (const [ip, hits] of postRateLimit) {
    const fresh = hits.filter(ts => now - ts < POST_RATE_WINDOW_MS);
    if (fresh.length === 0) postRateLimit.delete(ip);
    else postRateLimit.set(ip, fresh);
  }
  for (const [ip, hits] of eventRateLimit) {
    const fresh = hits.filter(ts => now - ts < EVENT_RATE_WINDOW_MS);
    if (fresh.length === 0) eventRateLimit.delete(ip);
    else eventRateLimit.set(ip, fresh);
  }
  for (const [ip, hits] of diagRateLimit) {
    const fresh = hits.filter(ts => now - ts < DIAG_IP_DAY_WINDOW_MS);
    if (fresh.length === 0) diagRateLimit.delete(ip);
    else diagRateLimit.set(ip, fresh);
  }
  for (const [ip, hits] of traceRateLimit) {
    const fresh = hits.filter(hit => now - hit.ts < TRACE_DAY_MS);
    if (fresh.length === 0) traceRateLimit.delete(ip);
    else traceRateLimit.set(ip, fresh);
  }
}
setInterval(() => pruneRateLimits(), 5 * 60 * 1000).unref();

// Conservazione dei report diagnostici: all'avvio e poi una volta al giorno.
// La stessa passata ricalcola i totali in memoria (corregge anche file tolti a
// mano). Ritorna quanti report ha cancellato.
function cleanupDiagnostics(now = Date.now()) {
  try {
    const scan = scanReports(DIAG_DIR, { maxAgeDays: DIAG_MAX_AGE_DAYS, now });
    if (scan.removed) console.log(`[calib-telemetry] removed ${scan.removed} diagnostic report(s) older than ${DIAG_MAX_AGE_DAYS} days`);
    diagStore.bytes = scan.bytes;
    diagStore.count = scan.count;
    diagStore.day = dayStartMs(now);
    diagStore.dayCount = scan.dayCount;
    diagStore.dayBytes = scan.dayBytes;
    warnDiagUsage();
    return scan.removed;
  } catch (e) {
    console.error('[calib-telemetry] diagnostics cleanup error:', e.code || e.name);
    return 0;
  }
}
cleanupDiagnostics();
setInterval(cleanupDiagnostics, 24 * 60 * 60 * 1000).unref();

// Lo stesso per le tracce: 365 giorni, e la coda spezzata del file di oggi.
function cleanupTraces(now = Date.now()) {
  try {
    return traceStore.cleanup(now);
  } catch (e) {
    console.error('[calib-telemetry] traces cleanup error:', e.code || e.name);
    return 0;
  }
}
cleanupTraces();
setInterval(() => cleanupTraces(), 24 * 60 * 60 * 1000).unref();

// Schema validation helpers
function isFiniteInRange(v, min, max) {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}

function isRfc3339DateTime(value) {
  if (typeof value !== 'string') return false;

  const match = value.match(
    /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$/
  );
  if (!match) return false;

  const [, yearText, monthText, dayText, hourText, minuteText, secondText,
    offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const offsetHour = offsetHourText === undefined ? 0 : Number(offsetHourText);
  const offsetMinute = offsetMinuteText === undefined ? 0 : Number(offsetMinuteText);

  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  return month >= 1 && month <= 12
    && day >= 1 && day <= daysInMonth[month - 1]
    && hour <= 23
    && minute <= 59
    && second <= 59
    && offsetHour <= 23
    && offsetMinute <= 59;
}

function isOffNoise(v) {
  if (!Array.isArray(v) || v.length !== 2) return false;
  return isFiniteInRange(v[0], 0, 200) && isFiniteInRange(v[1], 0, 200);
}

function isCalibSlot(v) {
  if (v === null || v === undefined) return true; // null is valid
  if (typeof v !== 'object' || Array.isArray(v)) return false;
  // Must have exactly off and noise keys
  const keys = Object.keys(v);
  if (keys.length !== 2 || !keys.includes('off') || !keys.includes('noise')) return false;
  return isOffNoise(v.off) && isOffNoise(v.noise);
}

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  't', 'board', 'fw', 'before', 'after', 'passes', 'unstableEvents', 'gate', 'gateOff',
]);

function validateBody(body) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return 'Body must be a JSON object';
  }

  // Reject unknown top-level keys
  for (const key of Object.keys(body)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      return `Unknown field: ${key}`;
    }
  }

  // t: RFC 3339 date-time, matching OpenAPI format: date-time.
  if (!isRfc3339DateTime(body.t)) {
    return 'Field "t" must be an RFC 3339 date-time string';
  }

  // board: string ≤ 20 chars or null
  if (body.board !== null && body.board !== undefined) {
    if (typeof body.board !== 'string' || body.board.length > 20) {
      return 'Field "board" must be a string ≤ 20 chars or null';
    }
  } else if (!('board' in body)) {
    return 'Field "board" is required';
  }

  // fw: integer or null
  if (body.fw !== null && body.fw !== undefined) {
    if (typeof body.fw !== 'number' || !Number.isInteger(body.fw)) {
      return 'Field "fw" must be an integer or null';
    }
  } else if (!('fw' in body)) {
    return 'Field "fw" is required';
  }

  // before, after: null or { off: [num,num], noise: [num,num] }
  if (!('before' in body)) return 'Field "before" is required';
  if (!isCalibSlot(body.before)) {
    return 'Field "before" must be null or { off: [num,num], noise: [num,num] } with values 0–200';
  }

  if (!('after' in body)) return 'Field "after" is required';
  if (!isCalibSlot(body.after)) {
    return 'Field "after" must be null or { off: [num,num], noise: [num,num] } with values 0–200';
  }

  // passes: array of ≤ 8 finite numbers
  if (!('passes' in body)) return 'Field "passes" is required';
  if (!Array.isArray(body.passes) || body.passes.length > 8) {
    return 'Field "passes" must be an array of ≤ 8 numbers';
  }
  for (const p of body.passes) {
    if (typeof p !== 'number' || !Number.isFinite(p)) {
      return 'Field "passes" must contain only finite numbers';
    }
  }

  // unstableEvents: integer 0–100
  if (!('unstableEvents' in body)) return 'Field "unstableEvents" is required';
  if (
    typeof body.unstableEvents !== 'number' ||
    !Number.isInteger(body.unstableEvents) ||
    body.unstableEvents < 0 ||
    body.unstableEvents > 100
  ) {
    return 'Field "unstableEvents" must be an integer 0–100';
  }

  // gate: finite number 0–1
  if (!('gate' in body)) return 'Field "gate" is required';
  if (!isFiniteInRange(body.gate, 0, 1)) {
    return 'Field "gate" must be a finite number 0–1';
  }

  // gateOff: boolean
  if (!('gateOff' in body)) return 'Field "gateOff" is required';
  if (typeof body.gateOff !== 'boolean') {
    return 'Field "gateOff" must be a boolean';
  }

  return null; // valid
}

// --- Routes ---

// POST /api/calib/v1/sessions
app.post('/api/calib/v1/sessions', (req, res) => {
  const validationError = validateBody(req.body);
  if (validationError) {
    return sendProblem(res, {
      status: 400,
      code: 'invalid_request',
      title: 'Invalid calibration session',
      detail: validationError,
      resolution: 'Correct the request body to match the schema published at /openapi.json, then retry.',
    });
  }

  // Check data file size
  try {
    const stat = fs.statSync(DATA_PATH);
    if (stat.size >= DATA_SIZE_LIMIT) {
      return sendProblem(res, {
        status: 507,
        code: 'storage_capacity_reached',
        title: 'Telemetry storage capacity reached',
        detail: 'The calibration telemetry store is temporarily at its configured capacity.',
        resolution: 'Do not retry automatically. Continue using the calibrator without telemetry.',
      });
    }
  } catch (e) {
    // File doesn't exist yet, that's fine
    if (e.code !== 'ENOENT') {
      console.error('[calib-telemetry] stat error:', e.message);
      return sendProblem(res, {
        status: 500,
        code: 'internal_error',
        title: 'Telemetry service error',
        detail: 'The service could not inspect its storage.',
        resolution: 'Do not retry immediately. Continue using the calibrator without telemetry.',
      });
    }
  }

  // Build the validated record — NEVER include IP, user-agent, or request metadata
  const record = {
    t: req.body.t,
    board: req.body.board ?? null,
    fw: req.body.fw ?? null,
    before: req.body.before ?? null,
    after: req.body.after ?? null,
    passes: req.body.passes,
    unstableEvents: req.body.unstableEvents,
    gate: req.body.gate,
    gateOff: req.body.gateOff,
    receivedAt: new Date().toISOString(),
  };

  try {
    // Ensure directory exists
    const dir = path.dirname(DATA_PATH);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(DATA_PATH, JSON.stringify(record) + '\n', 'utf8');
  } catch (e) {
    console.error('[calib-telemetry] write error:', e.message);
    return sendProblem(res, {
      status: 500,
      code: 'internal_error',
      title: 'Telemetry service error',
      detail: 'The service could not store the calibration session.',
      resolution: 'Do not retry immediately. Continue using the calibrator without telemetry.',
    });
  }

  return res.status(204).end();
});

// POST /api/calib/v2/events
//
// Un evento per richiesta, validato contro il contratto (schema chiuso: ogni
// campo obbligatorio, nessun campo sconosciuto a nessun livello, stringhe solo
// enum). Il record è l'evento così com'è più `receivedDay` (data UTC, niente
// ora): la pagina non manda orari, e il giorno basta a separare le release.
// Mai IP, user-agent, header o altri metadati della richiesta.
app.post('/api/calib/v2/events', (req, res) => {
  const validationError = validateEventV2(req.body);
  if (validationError) {
    return sendProblem(res, {
      status: 400,
      code: 'invalid_request',
      title: 'Invalid calibration event',
      detail: validationError,
      resolution: 'Correct the request body to match CalibrationEventV2 in /openapi.json, then retry.',
    });
  }

  try {
    const stat = fs.statSync(DATA_V2_PATH);
    if (stat.size >= DATA_V2_SIZE_LIMIT) {
      return sendProblem(res, {
        status: 507,
        code: 'storage_capacity_reached',
        title: 'Telemetry storage capacity reached',
        detail: 'The calibration telemetry store is temporarily at its configured capacity.',
        resolution: 'Do not retry automatically. Continue using the calibrator without telemetry.',
      });
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error('[calib-telemetry] v2 stat error:', e.message);
      return sendProblem(res, {
        status: 500,
        code: 'internal_error',
        title: 'Telemetry service error',
        detail: 'The service could not inspect its storage.',
        resolution: 'Do not retry immediately. Continue using the calibrator without telemetry.',
      });
    }
  }

  // Copia profonda dell'evento validato: nessun riferimento al body vivo.
  const record = { ...JSON.parse(JSON.stringify(req.body)), receivedDay: new Date().toISOString().slice(0, 10) };

  try {
    fs.mkdirSync(path.dirname(DATA_V2_PATH), { recursive: true });
    fs.appendFileSync(DATA_V2_PATH, JSON.stringify(record) + '\n', 'utf8');
  } catch (e) {
    console.error('[calib-telemetry] v2 write error:', e.message);
    return sendProblem(res, {
      status: 500,
      code: 'internal_error',
      title: 'Telemetry service error',
      detail: 'The service could not store the calibration event.',
      resolution: 'Do not retry immediately. Continue using the calibrator without telemetry.',
    });
  }

  return res.status(204).end();
});

// POST /api/calib/v2/diagnostics
//
// Un report validato contro contract/diagnostics-v1.schema.json (schema
// chiuso a ogni livello; gli eventi `calib` anche contro il contratto v2).
// Il file è il report così com'è più `receivedDay`; la risposta è il codice da
// citare in un issue. Mai IP, user-agent o header nel file.
app.post('/api/calib/v2/diagnostics', (req, res) => {
  const validationError = validateDiagnostics(req.body);
  if (validationError) {
    return sendProblem(res, {
      status: 400,
      code: 'invalid_request',
      title: 'Invalid diagnostic report',
      detail: validationError,
      resolution: 'Correct the request body to match DiagnosticsReportV1, then retry.',
    });
  }

  const now = new Date();
  const body = reportRecord(req.body, now);
  const bytes = Buffer.byteLength(body, 'utf8');
  if (diagCapacityProblem(res, now.getTime(), bytes)) return;

  let code;
  try {
    code = saveReport(DIAG_DIR, body, now);
  } catch (e) {
    console.error('[calib-telemetry] diagnostics write error:', e.code || e.name);
    return sendProblem(res, {
      status: 500,
      code: 'internal_error',
      title: 'Telemetry service error',
      detail: 'The service could not store the diagnostic report.',
      resolution: 'Do not retry immediately. Download the report and attach it to the issue instead.',
    });
  }
  diagStore.bytes += bytes;
  diagStore.count += 1;
  diagStore.dayBytes += bytes;
  diagStore.dayCount += 1;
  warnDiagUsage();

  return res.status(201).json({ code });
});

// GET /api/calib/health — public minimal
app.get('/api/calib/health', (req, res) => {
  res.json({ status: 'ok' });
});

// GET /health — full local health (not proxied by nginx)
function countLines(file) {
  try {
    const content = fs.readFileSync(file, 'utf8');
    return content.split('\n').filter(l => l.trim().length > 0).length;
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error('[calib-telemetry] health read error:', e.message);
    }
    return 0;
  }
}

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    sessionLines: countLines(DATA_PATH),
    eventV2Lines: countLines(DATA_V2_PATH),
    diagnosticReports: diagStore.count,
    ...traceStore.figures(Date.now()),
  });
});

app.use('/api/calib', (req, res) => sendProblem(res, {
  status: 404,
  code: 'endpoint_not_found',
  title: 'Calibration API endpoint not found',
  detail: `No calibration API endpoint matches ${req.method} ${req.originalUrl}.`,
  resolution: 'Use one of the endpoints published at /openapi.json.',
}));

// Rimuove caratteri di controllo (newline compresi) e limita la lunghezza:
// anche in un errore 5xx genuino (bug nostro, non input malformato) il
// messaggio o lo stack possono incorporare contenuto lato client — non è
// solo il caso del SyntaxError di body-parser — quindi non basta fidarsi
// della sorgente dell'errore, va sempre sanificato prima di finire nel log.
function sanitizeForLog(v, maxLen = 500) {
  return String(v).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, maxLen);
}

// Route di solo test: fa transitare un errore 5xx genuino attraverso il
// global error handler qui sotto, per verificare che sanitizzi message/stack
// invece di sopprimerli come nel caso 4xx. Montata solo sotto NODE_ENV=test,
// mai in produzione.
if (process.env.NODE_ENV === 'test') {
  app.post('/__test/throw-500', (req, res, next) => {
    const err = new Error(`boom: ${req.body && req.body.injected}`);
    err.status = 500;
    next(err);
  });
}

// Global error handler
//
// Per gli errori attribuibili al client (4xx, tipicamente SyntaxError di
// body-parser su un body malformato) non logga mai err.message: quel
// messaggio incorpora una fetta letterale del corpo della richiesta, e un
// client non autenticato potrebbe iniettare newline per far sembrare log di
// servizio righe che in realtà controlla lui. type/status bastano a
// diagnosticare senza riportare input del client nel log.
//
// Per i 5xx invece il messaggio serve — è il momento in cui un bug nostro va
// diagnosticato, e il log è l'unica traccia su questa VPS — quindi si logga
// anche message e stack, ma sanificati: possono comunque portarsi dietro
// contenuto del client.
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) {
    console.error(
      '[unhandled]', err.type || err.name || 'error', status,
      sanitizeForLog(err.message), sanitizeForLog(err.stack)
    );
  } else {
    console.error('[unhandled]', err.type || err.name || 'error', status);
  }
  if (res.headersSent) return next(err);
  if (status === 413) {
    const limit = req.path.startsWith('/api/calib/v2/diagnostics') ? '512 KB'
      : req.path.startsWith('/api/calib/v2/') ? '4 KB' : '8 KB';
    return sendProblem(res, {
      status: 413,
      code: 'payload_too_large',
      title: 'Calibration payload too large',
      detail: `The JSON request body exceeds the ${limit} limit.`,
      resolution: `Send only the documented calibration fields and keep the body under ${limit}.`,
    });
  }
  if (status === 415) {
    return sendUnsupportedMediaProblem(res);
  }
  if (status >= 400 && status < 500) {
    return sendProblem(res, {
      status: 400,
      code: 'invalid_request',
      title: 'Invalid JSON request',
      detail: 'The request body is not valid JSON.',
      resolution: 'Send a valid application/json object matching the schema at /openapi.json.',
    });
  }
  return sendProblem(res, {
    status: 500,
    code: 'internal_error',
    title: 'Telemetry service error',
    detail: 'The service could not process the request.',
    resolution: 'Do not retry immediately. Continue using the calibrator without telemetry.',
  });
});

if (require.main === module) {
  app.listen(PORT, '127.0.0.1', () =>
    console.log(`calib-telemetry running on port ${PORT} — data: ${DATA_PATH}`)
  );
}

module.exports = { app, cleanupDiagnostics, cleanupTraces, checkTraceRateLimit, pruneRateLimits, DIAG_DIR, TRACES_DIR };
