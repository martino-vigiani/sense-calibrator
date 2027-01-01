'use strict';

// Tracce grezze di Sense-Calibrator (POST /api/calib/v2/traces), dalla
// specifica docs/raw-traces.md. Una richiesta = una parte binaria:
//
//   prefisso di 20 byte | intestazione JSON (H byte) | payload (Z byte)
//
// Qui: lettura del corpo con un tetto, controllo della parte, salvataggio in un
// file al giorno (UTC) e conservazione. Gli stati HTTP e le quote per IP sono
// in server.js. I byte ricevuti si salvano identici, dopo la loro lunghezza in
// u32 LE: nessun IP, nessuna ora, niente della richiesta.
//
// Il contratto dell'intestazione è contract/traces-v1.schema.json, copia
// identica di ops/calib-telemetry/contract/. Nessun messaggio d'errore riporta
// valori ricevuti.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const { validateEventV2, validateSchema } = require('./events-v2');

const TRACES_SCHEMA = require('./contract/traces-v1.schema.json');

const PREFIX = 20;
const MAGIC = Buffer.from('SCRT', 'latin1');
const HEADER_MIN = 2;
const HEADER_MAX = 16_384;
const PAYLOAD_MAX = 960_000;
const BODY_MAX = 1_000_000;
const PART_REPORTS = 12_000;
const IRREGULAR_MAX_LEN = 128;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_FILE_RE = /^\d{4}-\d{2}-\d{2}\.sctp$/;

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// --- Controllo di una parte ---

/** I campi del prefisso, o una stringa d'errore. */
function parsePrefix(body) {
  if (body.length < PREFIX) return '$body: shorter than the 20-byte prefix';
  if (body.compare(MAGIC, 0, 4, 0, 4) !== 0) return '$body: unknown magic';
  if (body[4] !== 1) return '$body: unsupported container version';
  const method = body[5];
  if (method > 1) return '$body: unsupported method';
  const headerLen = body.readUInt16LE(6);
  if (headerLen < HEADER_MIN || headerLen > HEADER_MAX) return '$body: header length out of range';
  const payloadLen = body.readUInt32LE(8);
  const storedLen = body.readUInt32LE(12);
  if (payloadLen > PAYLOAD_MAX) return '$body: payload length out of range';
  if (body.length !== PREFIX + headerLen + storedLen) return '$body: length does not match the prefix';
  if (method === 0 && storedLen !== payloadLen) return '$body: stored payload length mismatch';
  return { method, headerLen, payloadLen, storedLen, crc: body.readUInt32LE(16) };
}

/** null se l'intestazione rispetta il contratto, altrimenti il primo errore. */
function validateTraceHeader(h) {
  const error = validateSchema(h, TRACES_SCHEMA);
  if (error) return error;
  // Regole fra campi, che il sottoinsieme di JSON Schema non esprime.
  if (h.part >= h.parts) return '$.part: must be below parts';
  if (h.parts !== Math.max(1, Math.ceil(h.reportsTotal / PART_REPORTS))) return '$.parts: must match reportsTotal';
  const expected = h.part < h.parts - 1 ? PART_REPORTS : h.reportsTotal - PART_REPORTS * (h.parts - 1);
  if (h.reports !== expected) return '$.reports: must match part and reportsTotal';
  if (h.pre > h.reportsTotal) return '$.pre: must not exceed reportsTotal';
  if ((h.start !== null) !== (h.kind === 'quick')) return '$.start: must be set for quick only';
  if (h.notStarted !== null && (h.kind !== 'guided' || h.event !== null)) return '$.notStarted: needs guided without an event';
  if (h.preflight !== null && h.kind !== 'quick') return '$.preflight: needs quick';
  if (h.event !== null) {
    const inner = validateEventV2(h.event);
    if (inner) return `$.event${inner.slice(1)}`;
    if (h.event.type !== h.kind) return '$.event.type: must match kind';
    for (const key of ['sid', 'board', 'fw']) {
      if (h.event[key] !== h[key]) return `$.event.${key}: must match the trace`;
    }
  }
  return null;
}

// Esattamente UN membro gzip senza campi facoltativi (FLG = 0: nessun nome o
// commento, cioè nessun testo libero), che finisce con il corpo. L'uscita non
// supera mai `size` byte.
function gunzipExact(stored, size, crc) {
  if (stored.length < 18 || stored[0] !== 0x1f || stored[1] !== 0x8b || stored[2] !== 8 || stored[3] !== 0) return null;
  let out;
  try {
    const { buffer, engine } = zlib.inflateRawSync(stored.subarray(10), { maxOutputLength: Math.max(1, size), info: true });
    if (engine.bytesWritten !== stored.length - 18) return null;
    out = buffer;
  } catch {
    return null;
  }
  const tail = stored.length - 8;
  if (out.length !== size || stored.readUInt32LE(tail) !== crc || stored.readUInt32LE(tail + 4) !== size) return null;
  return out;
}

/** Le voci irregolari riempiono esattamente la coda del payload? */
function irregularFits(payload, offset, count) {
  let at = offset;
  for (let i = 0; i < count; i++) {
    if (at + 12 > payload.length) return false;
    const len = payload[at + 9];
    if (len > IRREGULAR_MAX_LEN || payload.readUInt16LE(at + 10) !== 0) return false;
    at += 12 + len;
  }
  return at === payload.length;
}

/** null se la parte è valida, altrimenti il primo errore (per il 400). */
function validateTracePart(body) {
  const prefix = parsePrefix(body);
  if (typeof prefix === 'string') return prefix;
  const { method, headerLen, payloadLen, crc } = prefix;
  let header;
  try {
    header = JSON.parse(utf8.decode(body.subarray(PREFIX, PREFIX + headerLen)));
  } catch {
    return '$: header is not valid UTF-8 JSON';
  }
  const error = validateTraceHeader(header);
  if (error) return error;
  const fixed = header.reports * (header.rowLen + 8) + 16 * header.markers;
  // Prima di decomprimere: la lunghezza dichiarata deve tornare con i conteggi.
  if (payloadLen < fixed + 12 * header.irregular
    || payloadLen > fixed + (12 + IRREGULAR_MAX_LEN) * header.irregular) return '$payload: length does not match the header';
  const stored = body.subarray(PREFIX + headerLen);
  const payload = method === 0 ? stored : gunzipExact(stored, payloadLen, crc);
  if (!payload) return '$payload: does not decompress to its declared length';
  if (zlib.crc32(payload) !== crc) return '$payload: checksum mismatch';
  if (!irregularFits(payload, fixed, header.irregular)) return '$payload: malformed irregular reports';
  return null;
}

// --- Lettura del corpo ---

/**
 * Il corpo grezzo, mai più di `limit` byte in memoria e mai oltre `timeoutMs`.
 * Ritorna { body } oppure { error: 'too-large' | 'timeout' | 'aborted' }.
 * Dopo un errore il resto si scarta senza tenerlo.
 */
function readBody(req, { limit, timeoutMs }) {
  return new Promise((resolve) => {
    const declared = Number(req.headers['content-length']);
    if (declared > limit) { resolve({ error: 'too-large' }); return; }
    let chunks = [];
    let size = 0;
    const done = (result) => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('close', onGone);
      req.off('error', onGone);
      chunks = null;
      if (result.error) {
        req.on('error', () => {}); // la connessione può cadere mentre si scarta
        req.resume();
      }
      resolve(result);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) done({ error: 'too-large' });
      else chunks.push(chunk);
    };
    const onEnd = () => done({ body: Buffer.concat(chunks, size) });
    const onGone = () => done({ error: 'aborted' });
    const timer = setTimeout(() => done({ error: 'timeout' }), timeoutMs);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('close', onGone);
    req.on('error', onGone);
  });
}

const DISCARD_MAX_BYTES = 8 * 1024 * 1024;
const DISCARD_MAX_MS = 30_000;

/** Legge e butta il resto del corpo, al massimo 8 MiB o 30 s (come il Rust). */
function discardBody(req) {
  if (req.readableEnded || req.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    let size = 0;
    const done = () => {
      clearTimeout(timer);
      req.off('data', onData);
      for (const event of ['end', 'close', 'error']) req.off(event, done);
      req.on('error', () => {});
      req.resume();
      resolve();
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > DISCARD_MAX_BYTES) done();
    };
    const timer = setTimeout(done, DISCARD_MAX_MS);
    req.on('data', onData);
    for (const event of ['end', 'close', 'error']) req.on(event, done);
    req.resume();
  });
}

// --- Archivio ---

const dayName = ms => new Date(ms).toISOString().slice(0, 10);
const dayStart = ms => Math.floor(ms / DAY_MS) * DAY_MS;

/** Inizio del giorno (ms UTC) dal nome del file, o null se non è un nostro file. */
function fileDay(name) {
  if (!DAY_FILE_RE.test(name)) return null;
  const ms = Date.parse(`${name.slice(0, 10)}T00:00:00.000Z`);
  return Number.isFinite(ms) && dayName(ms) === name.slice(0, 10) ? ms : null;
}

const WINDOW = 64 * 1024;

/** Lunghezza del record che inizia in `b[at]` (u32 + prefisso), o 0 se non è un record. */
function recordLength(b, at) {
  const len = b.readUInt32LE(at);
  const p = at + 4;
  if (len > BODY_MAX || b.compare(MAGIC, 0, 4, p, p + 4) !== 0 || b[p + 4] !== 1) return 0;
  const headerLen = b.readUInt16LE(p + 6);
  if (headerLen < HEADER_MIN || headerLen > HEADER_MAX) return 0;
  return PREFIX + headerLen + b.readUInt32LE(p + 12) === len ? 4 + len : 0;
}

/**
 * Cammina sui record di un file aperto leggendone solo i prefissi. Ritorna
 * `end`, la fine dell'ultimo record intero, e quanti sono. Dove un record non
 * torna cerca il successivo: un pezzo rovinato in mezzo non nasconde quelli
 * dopo. Tutto ciò che sta oltre `end` è la coda di una scrittura interrotta.
 */
function walkRecords(fd, size) {
  const head = Buffer.alloc(4 + PREFIX);
  const window = Buffer.alloc(WINDOW);
  let at = 0;
  let end = 0;
  let count = 0;
  const wholeAt = (pos) => {
    if (pos + head.length > size || fs.readSync(fd, head, 0, head.length, pos) !== head.length) return 0;
    const len = recordLength(head, 0);
    return len && pos + len <= size ? len : 0;
  };
  const search = (from) => {
    for (let pos = from; pos + head.length <= size;) {
      const n = fs.readSync(fd, window, 0, WINDOW, pos);
      if (n < head.length) return -1;
      const last = n - head.length;
      for (let i = window.indexOf(MAGIC, 4); i >= 0 && i - 4 <= last; i = window.indexOf(MAGIC, i + 1)) {
        const len = recordLength(window, i - 4);
        if (len && pos + i - 4 + len <= size) return pos + i - 4;
      }
      pos += last + 1;
    }
    return -1;
  };
  while (at < size) {
    const len = wholeAt(at);
    if (len) {
      at += len;
      end = at;
      count += 1;
    } else {
      at = search(at + 1);
      if (at < 0) break;
    }
  }
  return { end, count };
}

/**
 * Un file al giorno, solo in coda. I totali stanno in memoria: si calcolano
 * all'avvio e con la pulizia quotidiana. Del file di oggi si ricorda la
 * dimensione: se su disco è diversa (scrittura interrotta, file tolto a mano)
 * si rilegge e si toglie la coda spezzata prima di aggiungere altro.
 */
function createTraceStore({ dir, dirLimit, dailyLimit, maxAgeDays = 365, warnRatio = 0.8 }) {
  const state = { bytes: 0, files: 0, day: 0, dayBytes: 0, dayParts: 0, warned: false };
  const todayFile = () => path.join(dir, `${dayName(state.day)}.sctp`);

  function roll(now) {
    const day = dayStart(now);
    if (day === state.day) return;
    state.day = day;
    state.dayBytes = 0;
    state.dayParts = 0;
  }

  // Porta i totali alla dimensione vera del file di oggi.
  function setToday(size, parts) {
    if (state.dayBytes === 0 && size > 0) state.files += 1;
    if (state.dayBytes > 0 && size === 0) state.files = Math.max(0, state.files - 1);
    state.bytes = Math.max(0, state.bytes + size - state.dayBytes);
    state.dayBytes = size;
    state.dayParts = parts;
  }

  function sync(now) {
    roll(now);
    let fd;
    try {
      if (fs.statSync(todayFile()).size === state.dayBytes) return;
      fd = fs.openSync(todayFile(), 'r+');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      setToday(0, 0);
      return;
    }
    try {
      const { size } = fs.fstatSync(fd);
      const { end, count } = walkRecords(fd, size);
      if (end < size) {
        fs.ftruncateSync(fd, end);
        console.warn(`[calib-telemetry] removed a torn trace record (${size - end} bytes)`);
      }
      setToday(end, count);
    } finally {
      fs.closeSync(fd);
    }
  }

  function warn() {
    const high = state.bytes >= dirLimit * warnRatio;
    if (high && !state.warned) {
      const mb = n => (n / 1e6).toFixed(1);
      console.warn(`[calib-telemetry] trace store above ${warnRatio * 100}% of its cap: ${mb(state.bytes)} of ${mb(dirLimit)} MB`);
    }
    state.warned = high;
  }

  return {
    dir,
    /** 'full' | 'daily' | null per altri `bytes` byte. */
    capacity(now, bytes = 0) {
      roll(now);
      if (state.bytes + bytes > dirLimit) return 'full';
      if (state.dayBytes + bytes > dailyLimit) return 'daily';
      return null;
    },

    /** Secondi alla mezzanotte UTC. */
    secondsToMidnight: now => Math.max(1, Math.ceil((dayStart(now) + DAY_MS - now) / 1000)),

    /**
     * Aggiunge una parte. Ritorna 'full' | 'daily' se non c'è posto, null se
     * salvata; lancia se il disco non scrive. Tutto sincrono: due richieste
     * insieme non possono superare il tetto, né mescolare i byte.
     */
    append(body, now) {
      sync(now);
      const record = Buffer.allocUnsafe(4 + body.length);
      record.writeUInt32LE(body.length, 0);
      body.copy(record, 4);
      const full = this.capacity(now, record.length);
      if (full) return full;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700); // mkdir non tocca una cartella che esiste già
      const fd = fs.openSync(todayFile(), 'a', 0o600);
      try {
        fs.fchmodSync(fd, 0o600);
        try {
          fs.appendFileSync(fd, record);
        } catch (e) {
          // Scrittura a metà (disco pieno): si torna com'era. Se non riesce
          // nemmeno questo, sync() se ne accorge alla prossima parte.
          try { fs.ftruncateSync(fd, state.dayBytes); } catch { /* vedi sopra */ }
          throw e;
        }
      } finally {
        fs.closeSync(fd);
      }
      setToday(state.dayBytes + record.length, state.dayParts + 1);
      warn();
      return null;
    },

    /**
     * All'avvio e una volta al giorno: cancella i file dei giorni oltre
     * `maxAgeDays` (dal nome, non dal mtime) e ricalcola i totali. Tocca solo
     * file normali con il nome di un giorno. Un file che non si cancella non
     * ferma gli altri e continua a contare. Ritorna quanti ne ha tolti.
     */
    cleanup(now) {
      let removed = 0;
      let names = [];
      try {
        names = fs.readdirSync(dir).sort();
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      const today = dayStart(now);
      let bytes = 0;
      let files = 0;
      for (const name of names) {
        const day = fileDay(name);
        if (day === null) continue;
        const file = path.join(dir, name);
        try {
          const stat = fs.lstatSync(file);
          if (!stat.isFile()) continue;
          if (today - day >= maxAgeDays * DAY_MS) {
            try {
              fs.unlinkSync(file);
              removed += 1;
              continue;
            } catch (e) {
              // Resta sul disco, quindi resta nei totali: si riprova domani.
              if (e.code === 'ENOENT') continue;
              console.error('[calib-telemetry] traces cleanup error:', e.code || e.name);
            }
          }
          if (day === today) continue; // oggi lo conta sync()
          bytes += stat.size;
          if (stat.size > 0) files += 1;
        } catch (e) {
          if (e.code !== 'ENOENT') console.error('[calib-telemetry] traces cleanup error:', e.code || e.name);
        }
      }
      Object.assign(state, { bytes, files, day: today, dayBytes: 0, dayParts: 0 });
      if (removed) console.log(`[calib-telemetry] removed ${removed} trace file(s) older than ${maxAgeDays} days`);
      sync(now);
      warn();
      return removed;
    },

    /** Per /health locale: solo conteggi. */
    figures(now) {
      roll(now);
      return { traceDays: state.files, traceBytes: state.bytes, tracePartsToday: state.dayParts, traceBytesToday: state.dayBytes };
    },
  };
}

module.exports = {
  TRACES_SCHEMA, BODY_MAX, PAYLOAD_MAX, HEADER_MAX, validateTraceHeader, validateTracePart, readBody, discardBody, createTraceStore,
};
