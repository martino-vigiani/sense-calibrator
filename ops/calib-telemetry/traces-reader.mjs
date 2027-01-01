// Lettore locale delle tracce grezze (docs/raw-traces.md): file giornalieri
// `YYYY-MM-DD.sctp` scaricati in data/traces/. Salta i record spezzati,
// ricompone le parti, toglie ripetizioni, segna i report condivisi e confronta
// con gli eventi v2 (controllo 20). Le parti le decodifica trace-part.mjs, con
// le stesse regole del servizio. Solo Node, nessuna dipendenza.
//
// Sono dati privati: qui si stampano solo conteggi.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateEventV2 } from '../../js/telemetry-v2.js';
import { decodePart, openPart } from './trace-part.mjs';

const PART_REPORTS = 12_000;
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.sctp$/;
const HEAD = 24; // lunghezza u32 + prefisso

/** Lunghezza del record che inizia in `at`, o 0. Stessa prova del servizio. */
function recordLength(file, at) {
  if (at + HEAD > file.length || file.toString('latin1', at + 4, at + 8) !== 'SCRT' || file[at + 8] !== 1) return 0;
  const len = file.readUInt32LE(at);
  const H = file.readUInt16LE(at + 10);
  if (len > 1_000_000 || 20 + H + file.readUInt32LE(at + 16) !== len || at + 4 + len > file.length) return 0;
  return 4 + len;
}

/**
 * I record di un file giornaliero: { records: [{ offset, length }], damaged,
 * damagedBytes }. Un pezzo rovinato si salta cercando il record dopo.
 */
export function scanDay(file) {
  const records = [];
  let damaged = 0;
  let damagedBytes = 0;
  for (let at = 0; at < file.length;) {
    const len = recordLength(file, at);
    if (len) {
      records.push({ offset: at + 4, length: len - 4 });
      at += len;
      continue;
    }
    let next = file.indexOf('SCRT', at + 5, 'latin1');
    while (next >= 0 && !recordLength(file, next - 4)) next = file.indexOf('SCRT', next + 1, 'latin1');
    const end = next < 0 ? file.length : next - 4;
    damaged += 1;
    damagedBytes += end - at;
    at = end;
  }
  return { records, damaged, damagedBytes };
}

export function listDays(dir, { since = null, until = null } = {}) {
  return fs.readdirSync(dir).filter(n => DAY_FILE.test(n)).sort()
    .filter(n => (!since || n.slice(0, 10) >= since) && (!until || n.slice(0, 10) <= until))
    .map(n => ({ day: n.slice(0, 10), file: path.join(dir, n) }));
}

/** Intervalli ordinati e disgiunti [da, a): aggiunge e dice quanto era già coperto. */
function addRange(ranges, from, to) {
  let covered = 0;
  for (const [a, b] of ranges) covered += Math.max(0, Math.min(b, to) - Math.max(a, from));
  ranges.push([from, to]);
  ranges.sort((x, y) => x[0] - y[0]);
  for (let i = 1; i < ranges.length;) {
    if (ranges[i][0] <= ranges[i - 1][1]) {
      ranges[i - 1][1] = Math.max(ranges[i - 1][1], ranges[i][1]);
      ranges.splice(i, 1);
    } else i += 1;
  }
  return covered;
}

// Campi che le parti di una stessa traccia devono avere uguali.
const COMMON = ['app', 'scope', 'board', 'fw', 'kind', 'start', 'parts', 'reportsTotal', 'rowLen', 'pre', 'notStarted'];

/**
 * Indice delle tracce nei file indicati, senza tenere i report in memoria:
 * ogni parte ricorda dove sta. `sharedWith` sono gli intervalli di ordinali già
 * visti in una traccia precedente della stessa visita.
 */
export function indexTraces(days) {
  const input = { days: days.length, bytes: 0, records: 0, damaged: 0, damagedBytes: 0, invalid: 0, repeatedParts: 0, conflictingParts: 0 };
  const byKey = new Map();
  for (const { day, file } of days) {
    const bytes = fs.readFileSync(file);
    const { records, damaged, damagedBytes } = scanDay(bytes);
    input.bytes += bytes.length;
    input.records += records.length;
    input.damaged += damaged;
    input.damagedBytes += damagedBytes;
    for (const { offset, length } of records) {
      const body = bytes.subarray(offset, offset + length);
      let header;
      let payload;
      try { ({ header, payload } = openPart(body)); } catch { input.invalid += 1; continue; }
      const key = `${header.sid}/${header.trace}`;
      const trace = byKey.get(key) ?? { sid: header.sid, trace: header.trace, day, header, parts: new Map() };
      // Ripetuta = stesso contenuto, anche se il browser l'ha compressa diversamente.
      const digest = createHash('sha256').update(JSON.stringify(header)).update(payload).digest('hex');
      const same = trace.parts.get(header.part);
      const fits = COMMON.every(k => header[k] === trace.header[k])
        && header.ordinal0 - header.part * PART_REPORTS === trace.header.ordinal0 - trace.header.part * PART_REPORTS;
      if (same?.digest === digest) input.repeatedParts += 1;
      else if (same || !fits) input.conflictingParts += 1; // tiene la prima arrivata
      else {
        trace.parts.set(header.part, { file, offset, length, digest, header });
        byKey.set(key, trace);
      }
    }
  }

  const traces = [...byKey.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : a.trace - b.trace));
  const seen = new Map();
  for (const t of traces) {
    t.parts = [...t.parts.values()].sort((a, b) => a.header.part - b.header.part);
    // Le parti portano la stessa etichetta; l'evento si prende dalla prima che ce l'ha.
    t.event = t.parts.find(p => p.header.event)?.header.event ?? null;
    t.missingParts = Array.from({ length: t.header.parts }, (_, k) => k).filter(k => !t.parts.some(p => p.header.part === k));
    t.reports = t.parts.reduce((n, p) => n + p.header.reports, 0);
    const ranges = seen.get(t.sid) ?? [];
    seen.set(t.sid, ranges);
    t.sharedWith = ranges.map(r => [...r]);
    t.sharedReports = t.parts.reduce((n, { header: h }) => n + (h.reports ? addRange(ranges, h.ordinal0, h.ordinal0 + h.reports) : 0), 0);
  }
  return { input, traces };
}

/** Una traccia intera (le parti che ci sono), colonne affiancate. */
export function readTrace(t) {
  const L = t.header.rowLen;
  const n = t.reports;
  const out = {
    rowLen: L, reports: n, rows: Buffer.alloc(n * L), times: new Int32Array(n), delays: new Int32Array(n),
    ordinals: new Uint32Array(n), shared: new Uint8Array(n), markers: [], irregular: [],
  };
  let at = 0;
  for (const p of t.parts) {
    const body = Buffer.alloc(p.length);
    const fd = fs.openSync(p.file, 'r');
    try { fs.readSync(fd, body, 0, p.length, p.offset); } finally { fs.closeSync(fd); }
    const d = decodePart(body);
    d.rows.copy(out.rows, at * L);
    out.times.set(d.times, at);
    out.delays.set(d.delays, at);
    for (let k = 0; k < d.header.reports; k++) {
      const ordinal = d.header.ordinal0 + k;
      out.ordinals[at + k] = ordinal;
      out.shared[at + k] = t.sharedWith.some(([a, b]) => ordinal >= a && ordinal < b) ? 1 : 0;
    }
    out.markers.push(...d.markers);
    out.irregular.push(...d.irregular.map(x => ({ ...x, bytes: Buffer.from(x.bytes).toString('hex') })));
    at += d.header.reports;
  }
  return out;
}

export const outcomeOf = t => t.event?.outcome ?? (t.header.notStarted ? `not-started:${t.header.notStarted}` : 'no-event');

/** Solo conteggi, per tipo ed esito. */
export function summarize({ input, traces }) {
  const count = (o, k, n = 1) => { o[k] = (o[k] ?? 0) + n; };
  const total = {
    visits: new Set(traces.map(t => t.sid)).size, traces: traces.length, incompleteTraces: 0, missingParts: 0,
    traceNumberGaps: 0, reports: 0, sharedReports: 0, capped: 0, badTimes: 0, markersDropped: 0, irregularDropped: 0,
  };
  const end = {};
  const kinds = {};
  const last = new Map();
  for (const t of traces) {
    const h = t.header;
    if (t.missingParts.length) total.incompleteTraces += 1;
    total.missingParts += t.missingParts.length;
    total.reports += t.reports;
    total.sharedReports += t.sharedReports;
    total.capped += h.capped ? 1 : 0;
    for (const k of ['badTimes', 'markersDropped', 'irregularDropped']) total[k] += h[k];
    count(end, h.end);
    const v = last.get(t.sid) ?? { max: -1, n: 0 };
    last.set(t.sid, { max: Math.max(v.max, t.trace), n: v.n + 1 });
    const row = ((kinds[h.kind] ??= {})[outcomeOf(t)] ??= { traces: 0, incomplete: 0, reports: 0, sharedReports: 0 });
    row.traces += 1;
    row.incomplete += t.missingParts.length ? 1 : 0;
    row.reports += t.reports;
    row.sharedReports += t.sharedReports;
  }
  for (const { max, n } of last.values()) total.traceNumberGaps += max + 1 - n;
  return { input, total, end, kinds };
}

// --- Controllo 20: eventi v2 contro tracce, per esito ---

const SUCCESS = {
  quick: new Set(['centered', 'within-1-step', 'already-centered']),
  guided: new Set(['done']),
  range: new Set(['complete', 'already-closed']),
};

/** Eventi quick/guided/range validi da un JSONL, senza ripetizioni (sid + seq). */
export function readEvents(text) {
  const events = new Map();
  let invalid = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const { receivedDay, ...event } = JSON.parse(line);
      if (!SUCCESS[event.type]) continue;
      if (validateEventV2(event) || typeof receivedDay !== 'string') { invalid += 1; continue; }
      events.set(`${event.sid}/${event.seq}`, { event, day: receivedDay });
    } catch { invalid += 1; }
  }
  return { events, invalid };
}

// Intervallo di Wilson al 95% di una quota, con `n` anche non intero. A zero
// eventi resta largo: nessuna perdita su 30 visite non vuol dire zero.
function wilson(p, n) {
  const z2 = 1.96 ** 2;
  const mid = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (1.96 / (1 + z2 / n)) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

/**
 * Quante corse con un evento non hanno una traccia intera, per esito. Si
 * contano solo gli eventi di pagine che registravano (build >= la prima vista
 * nelle tracce) e dei giorni coperti dalle tracce.
 *
 * `lastDay` è l'ultimo giorno di tracce scaricato. Di quel giorno non si sa
 * ancora: la traccia può essere partita dopo la copia, o dopo mezzanotte. I
 * suoi eventi sono `pending`, fuori da quote e confronto.
 *
 * Il confronto fra corse fallite e riuscite è sulle visite, perché le corse di
 * una visita si somigliano: ogni gruppo vale (Σk)²/Σk² osservazioni (k = corse
 * per visita), cioè il caso peggiore in cui una visita perde tutto o niente.
 * L'intervallo è quello di Newcombe, da due Wilson.
 */
export function lossCheck(traces, { events }, { minimumCohort = 30, since = null, until = null, lastDay = null } = {}) {
  const withEvent = new Map(traces.filter(t => t.event).map(t => [`${t.sid}/${t.event.seq}`, t]));
  const firstDay = since ?? traces.reduce((d, t) => (d === null || t.day < d ? t.day : d), null);
  const openDay = lastDay ?? traces.reduce((d, t) => (d === null || t.day > d ? t.day : d), null);
  const firstApp = traces.reduce((a, t) => Math.min(a, t.header.app), Infinity);
  const recorded = new Set(traces.map(t => t.sid));
  const byOutcome = {};
  const group = { success: { runs: 0, lost: 0, visits: new Map() }, failure: { runs: 0, lost: 0, visits: new Map() } };
  let runs = 0;
  let pending = 0;
  let fromVisitsWithoutTraces = 0;
  for (const [key, { event, day }] of events) {
    if (firstDay === null || day < firstDay || (until && day > until) || event.app < firstApp) continue;
    const row = ((byOutcome[event.type] ??= {})[event.outcome] ??= { runs: 0, complete: 0, incomplete: 0, missing: 0, pending: 0 });
    if (day >= openDay) {
      row.pending += 1;
      pending += 1;
      continue;
    }
    const t = withEvent.get(key);
    const lost = !t || t.missingParts.length > 0;
    row.runs += 1;
    row[!t ? 'missing' : lost ? 'incomplete' : 'complete'] += 1;
    runs += 1;
    if (!recorded.has(event.sid)) fromVisitsWithoutTraces += 1;
    const g = group[SUCCESS[event.type].has(event.outcome) ? 'success' : 'failure'];
    g.runs += 1;
    g.lost += lost ? 1 : 0;
    g.visits.set(event.sid, (g.visits.get(event.sid) ?? 0) + 1);
  }
  const { success: s, failure: f } = group;
  const share = g => (g.runs ? g.lost / g.runs : null);
  const result = {
    runs, pending, fromVisitsWithoutTraces, byOutcome,
    tracesWithoutEvent: traces.filter(t => !t.event).length,
    tracesWhoseEventIsNotInTheFile: [...withEvent.keys()].filter(k => !events.has(k)).length,
    success: { runs: s.runs, visits: s.visits.size, lostShare: share(s) },
    failure: { runs: f.runs, visits: f.visits.size, lostShare: share(f) },
    difference: null, interval95: null, verdict: 'not-enough-data',
  };
  if (Math.min(s.runs, f.runs) < minimumCohort || Math.min(s.visits.size, f.visits.size) < minimumCohort / 3) return result;
  const bounds = g => wilson(share(g), g.runs ** 2 / [...g.visits.values()].reduce((sum, k) => sum + k * k, 0));
  const [ps, pf] = [share(s), share(f)];
  const [lowS, highS] = bounds(s);
  const [lowF, highF] = bounds(f);
  result.difference = pf - ps;
  result.interval95 = [pf - ps - Math.hypot(pf - lowF, highS - ps), pf - ps + Math.hypot(highF - pf, ps - lowS)];
  // "Chiaramente di più": oltre il rumore e almeno 5 punti.
  result.verdict = result.interval95[0] > 0 && pf - ps >= 0.05 ? 'failed-runs-lose-more'
    : result.interval95[1] >= 0.05 ? 'difference-not-excluded' : 'no-clear-difference';
  return result;
}

/**
 * Le tracce cominciate fra `since` e `until`. Legge anche il giorno prima e
 * quello dopo: una traccia che passa la mezzanotte ha le parti in due file, e
 * un evento delle 23:59 ha la sua nel file di domani.
 */
export function readRange(dir, { since = null, until = null } = {}) {
  const shift = (day, n) => day && new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);
  const index = indexTraces(listDays(dir, { since: shift(since, -1), until: shift(until, 1) }));
  const inside = t => (!since || t.day >= since) && (!until || t.day <= until);
  return {
    input: index.input,
    traces: index.traces.filter(inside), // da riassumere ed esportare
    all: index.traces.filter(t => !since || t.day >= since), // da confrontare con gli eventi
    lastDay: listDays(dir).at(-1)?.day ?? null,
  };
}

export const VERDICTS = {
  'failed-runs-lose-more': 'Failed runs lose clearly more traces than successful ones. Answers about failures drawn from traces are BIASED: say so next to any result.',
  'difference-not-excluded': 'No clear difference, but a gap of 5 points or more is still possible. Say so next to any result about failures.',
  'no-clear-difference': 'Failed runs do not lose clearly more traces than successful ones.',
  'not-enough-data': 'Too few runs to compare failed and successful ones.',
};

// --- Esportazione per Python ---

/** Un file .npy (formato 1.0) con un array strutturato, leggibile con numpy.load. */
function npy(trace) {
  const { reports: n, rowLen: L } = trace;
  const descr = `[('t_us', '<i4'), ('delay_us', '<i4'), ('ordinal', '<u4'), ('shared', '|u1'), ('report', '|u1', (${L},))]`;
  let text = `{'descr': ${descr}, 'fortran_order': False, 'shape': (${n},), }`;
  text += `${' '.repeat(63 - ((10 + text.length) % 64))}\n`;
  const head = Buffer.alloc(10);
  head.write('\x93NUMPY\x01\x00', 0, 'latin1');
  head.writeUInt16LE(text.length, 8);
  const size = 13 + L;
  const data = Buffer.alloc(n * size);
  for (let k = 0; k < n; k++) {
    const at = k * size;
    data.writeInt32LE(trace.times[k], at);
    data.writeInt32LE(trace.delays[k], at + 4);
    data.writeUInt32LE(trace.ordinals[k], at + 8);
    data[at + 12] = trace.shared[k];
    trace.rows.copy(data, at + 13, k * L, (k + 1) * L);
  }
  return Buffer.concat([head, Buffer.from(text, 'latin1'), data]);
}

/** Dentro un repository si scrive solo sotto data/: le tracce non si devono poter committare. */
export function assertPrivateOutput(dir) {
  let real = path.resolve(dir);
  const tail = [];
  while (!fs.existsSync(real)) {
    tail.unshift(path.basename(real));
    real = path.dirname(real);
  }
  real = path.join(fs.realpathSync(real), ...tail);
  for (let up = real; ; up = path.dirname(up)) {
    if (fs.existsSync(path.join(up, '.git')) && !path.relative(up, real).startsWith(`data${path.sep}`)) {
      throw new Error('inside a repository, traces can only be exported under data/');
    }
    if (up === path.dirname(up)) return;
  }
}

/** index.jsonl (una riga per traccia) + NNNNNN.npy. Cartella nuova o vuota, 700/600. */
export function exportTraces(traces, dir) {
  assertPrivateOutput(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.readdirSync(dir).length) throw new Error('the export folder is not empty');
  fs.chmodSync(dir, 0o700);
  const index = fs.openSync(path.join(dir, 'index.jsonl'), 'wx', 0o600);
  try {
    traces.forEach((t, i) => {
      const data = readTrace(t);
      const file = `${String(i).padStart(6, '0')}.npy`;
      fs.writeFileSync(path.join(dir, file), npy(data), { flag: 'wx', mode: 0o600 });
      const { part, reports, ordinal0, markers, irregular, v, event, ...common } = t.header;
      fs.writeSync(index, `${JSON.stringify({
        file, day: t.day, ...common, outcome: outcomeOf(t), event: t.event, reports: t.reports,
        sharedReports: t.sharedReports, missingParts: t.missingParts, markers: data.markers, irregular: data.irregular,
      })}\n`);
    });
  } finally { fs.closeSync(index); }
}
