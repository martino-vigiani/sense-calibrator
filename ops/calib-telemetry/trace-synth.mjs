// Tracce sintetiche per i test e il banco di parità: un codificatore scritto
// dalla specifica (docs/raw-traces.md, sezione 6), indipendente da quello della
// pagina. Nessun dato vero: i report sono inventati e ripetibili dal seme.
import { crc32, gzipSync } from 'node:zlib';

const PART_REPORTS = 12_000;

/** Quattro piani di byte, dal meno significativo. */
function planes(values) {
  const n = values.length;
  const out = Buffer.alloc(4 * n);
  for (let k = 0; k < n; k++) for (let p = 0; p < 4; p++) out[p * n + k] = (values[k] >> (8 * p)) & 0xff;
  return out;
}

/** Il payload non compresso. `reports`: array di Uint8Array lunghi `rowLen`. */
export function encodePayload({ reports, rowLen, times, delays, markers = [], irregular = [] }) {
  const n = reports.length;
  const columns = Buffer.alloc(n * rowLen);
  for (let c = 0; c < rowLen; c++) {
    for (let k = 0; k < n; k++) columns[c * n + k] = reports[k][c] - (k ? reports[k - 1][c] : 0);
  }
  const marks = Buffer.alloc(16 * markers.length);
  markers.forEach((m, j) => {
    marks.writeUInt32LE(m.i, 16 * j);
    marks.writeInt32LE(m.t, 16 * j + 4);
    marks[16 * j + 8] = m.code;
    marks[16 * j + 9] = m.a ?? 0;
    marks.writeUInt16LE(m.b ?? 0, 16 * j + 10);
    marks.writeUInt32LE(m.v ?? 0, 16 * j + 12);
  });
  const extra = irregular.map(({ i, t, id, bytes }) => {
    const b = Buffer.alloc(12 + bytes.length);
    b.writeUInt32LE(i, 0);
    b.writeInt32LE(t, 4);
    b[8] = id;
    b[9] = bytes.length;
    b.set(bytes, 12);
    return b;
  });
  return Buffer.concat([columns, planes(times.map((t, k) => t - (k ? times[k - 1] : 0))), planes(delays), marks, ...extra]);
}

/** Il contenitore. `over` sostituisce campi del prefisso o il payload compresso, per i corpi sbagliati. */
export function encodeContainer(header, payload, { method = 1, over = {} } = {}) {
  const head = Buffer.isBuffer(header) ? header : Buffer.from(typeof header === 'string' ? header : JSON.stringify(header), 'utf8');
  const stored = over.stored ?? (method === 1 ? gzipSync(payload, { level: 6 }) : payload);
  const prefix = Buffer.alloc(20);
  prefix.write('SCRT', 0, 'latin1');
  prefix[4] = over.version ?? 1;
  prefix[5] = over.method ?? method;
  prefix.writeUInt16LE(over.H ?? head.length, 6);
  prefix.writeUInt32LE(over.U ?? payload.length, 8);
  prefix.writeUInt32LE(over.Z ?? stored.length, 12);
  prefix.writeUInt32LE(over.crc ?? crc32(payload), 16);
  return Buffer.concat([prefix, head, stored]);
}

/** Generatore ripetibile (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Un report inventato: il contenuto dipende solo da `ordinal`, così due tracce vicine condividono davvero i report. */
export function synthReport(ordinal, rowLen) {
  const r = rng(ordinal + 1);
  const b = new Uint8Array(rowLen);
  for (let c = 0; c < rowLen; c++) b[c] = c < 4 ? 127 + Math.floor(r() * 2) : c === 6 ? ordinal : Math.floor(r() * 256);
  return b;
}

/**
 * Una traccia intera. Ritorna { parts: Buffer[], truth } dove `truth` è ciò che
 * una decodifica deve restituire. `header` sostituisce campi qualsiasi.
 */
export function synthTrace({
  sid = '1234abcd', trace = 0, kind = 'quick', event = null, total = 40, rowLen = 63, ordinal0 = 0,
  pre = Math.min(10, total), markers, irregular = [], method = 1, seed = 1, header = {},
} = {}) {
  const r = rng(seed);
  const reports = Array.from({ length: total }, (_, k) => synthReport(ordinal0 + k, rowLen));
  const times = [];
  const delays = [];
  for (let k = 0; k < total; k++) {
    times.push(k === 0 ? 0 : times[k - 1] + (r() < 0.01 ? -Math.floor(r() * 50) : 4000 + Math.floor(r() * 200) - 100));
    delays.push(Math.floor(r() * 900));
  }
  const at = i => times[Math.min(i, total - 1)] ?? 0;
  const marks = markers ?? [
    { i: pre, t: at(pre), code: 0x01, a: { quick: 1, guided: 2, range: 3 }[kind] },
    { i: total, t: at(total), code: 0x02 },
  ];
  const parts = Math.max(1, Math.ceil(total / PART_REPORTS));
  const out = [];
  for (let part = 0; part < parts; part++) {
    const from = part * PART_REPORTS;
    const to = Math.min(total, from + PART_REPORTS);
    const last = part === parts - 1;
    const mine = ({ i }) => i >= from && (last || i < to);
    const m = marks.filter(mine);
    const x = irregular.filter(mine);
    const h = {
      v: 1, scope: 6, sid, app: 20270110, board: event ? event.board : 'BDM-030', fw: event ? event.fw : 16777258,
      kind, start: kind === 'quick' ? 'normal' : null, trace, part, parts, reports: to - from, reportsTotal: total, rowLen,
      ordinal0: ordinal0 + from, pre, markers: m.length, irregular: x.length,
      markersDropped: 0, irregularDropped: 0, badTimes: 0, end: 'complete', capped: false, skipped: 0,
      event, notStarted: null, preflight: null, ...header,
    };
    out.push(encodeContainer(h, encodePayload({
      reports: reports.slice(from, to), rowLen, times: times.slice(from, to), delays: delays.slice(from, to), markers: m, irregular: x,
    }), { method }));
  }
  return { parts: out, truth: { reports, times, delays, markers: marks, irregular } };
}

/** Un record del file giornaliero: lunghezza u32 LE e byte della parte. */
export function dayRecord(part) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(part.length);
  return Buffer.concat([b, part]);
}
