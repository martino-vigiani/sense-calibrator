// Rigenera le fixture sintetiche del contratto delle tracce:
//   node ops/calib-telemetry/contract/build-traces-fixtures.mjs
// Scrive traces-v1.fixtures.json qui e la copia identica del servizio. Dopo,
// vanno aggiornate le impronte nei due test del contratto.
//
// L'encoder qui sotto è scritto a parte, riga per riga da docs/raw-traces.md, e
// non importa quello della pagina (js/trace/format.js): le fixture confrontano
// così due implementazioni indipendenti. I report sono inventati, mai letti da
// un controller. I byte gzip dipendono dalla versione di zlib di Node: per
// questo i test fissano il file, non il suo rifacimento.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { crc32, gzipSync } from 'node:zlib';

const HERE = new URL('./', import.meta.url);
const SERVER = new URL('../../../server/calib-telemetry/contract/', import.meta.url);
const EVENTS = JSON.parse(fs.readFileSync(new URL('events-v2.fixtures.json', HERE), 'utf8')).valid;
const eventOf = name => structuredClone(EVENTS.find(e => e.name === name).event);
const clone = value => JSON.parse(JSON.stringify(value));

/* ------------------------------ encoder ------------------------------ */

const i32 = values => {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, k) => b.writeInt32LE(v | 0, k * 4));
  return b;
};
const planes = bytes => {
  const n = bytes.length / 4;
  const out = Buffer.alloc(bytes.length);
  for (let p = 0; p < 4; p++) for (let k = 0; k < n; k++) out[p * n + k] = bytes[k * 4 + p];
  return out;
};
function payloadOf({ rows, times, delays, markers = [], irregular = [] }, rowLen) {
  const grid = Buffer.alloc(rows.length * rowLen);
  for (let c = 0; c < rowLen; c++) {
    for (let k = 0; k < rows.length; k++) {
      grid[c * rows.length + k] = (rows[k][c] - (k ? rows[k - 1][c] : 0)) & 0xff;
    }
  }
  const marks = markers.map(({ i, t, code, a = 0, b = 0, v = 0 }) => {
    const m = Buffer.alloc(16);
    m.writeUInt32LE(i, 0); m.writeInt32LE(t, 4); m[8] = code; m[9] = a; m.writeUInt16LE(b, 10); m.writeUInt32LE(v, 12);
    return m;
  });
  const odd = irregular.map(({ i, t, id, bytes }) => {
    const m = Buffer.alloc(12);
    m.writeUInt32LE(i, 0); m.writeInt32LE(t, 4); m[8] = id; m[9] = bytes.length;
    return Buffer.concat([m, Buffer.from(bytes)]);
  });
  return Buffer.concat([grid, planes(i32(times.map((t, k) => t - (k ? times[k - 1] : 0)))), planes(i32(delays)), ...marks, ...odd]);
}
// `patch` altera i campi del prefisso per i casi non validi.
function partOf(header, payload, { gzip = false, sent = null, patch = {} } = {}) {
  const head = Buffer.isBuffer(header) ? header : Buffer.from(JSON.stringify(header), 'utf8');
  const body = sent ?? (gzip ? gzipSync(payload, { level: 6 }) : payload);
  const p = Buffer.alloc(20);
  p.write(patch.magic ?? 'SCRT', 0, 'latin1');
  p[4] = patch.version ?? 1;
  p[5] = patch.method ?? (gzip ? 1 : 0);
  p.writeUInt16LE(patch.H ?? head.length, 6);
  p.writeUInt32LE(patch.U ?? payload.length, 8);
  p.writeUInt32LE(patch.Z ?? body.length, 12);
  p.writeUInt32LE((patch.crc ?? crc32(payload)) >>> 0, 16);
  return Buffer.concat([p, head, body]);
}

/* ------------------------------ dati finti ------------------------------ */

const SID = '3f9a01bc';
function headerOf(over = {}) {
  return {
    v: 1, scope: 6, sid: SID, app: 20270102, board: 'BDM-030', fw: 16777258, kind: 'quick', start: 'normal',
    trace: 0, part: 0, parts: 1, reports: 0, reportsTotal: 0, rowLen: 63, ordinal0: 0, pre: 0,
    markers: 0, irregular: 0, markersDropped: 0, irregularDropped: 0, badTimes: 0,
    end: 'complete', capped: false, skipped: 0, event: null, notStarted: null, preflight: null, ...over,
  };
}
const forHeader = (name, { board = 'BDM-030', fw = 16777258 } = {}) => ({ ...eventOf(name), sid: SID, board, fw });
// Report finti di 63 byte: stick quasi fermi, contatore e un orologio.
const row63 = k => {
  const b = new Array(63).fill(0);
  b[0] = 127 + (k % 7 === 0); b[1] = 128; b[2] = 127; b[3] = 128 - (k % 5 === 0);
  b[6] = k & 0xff; b[7] = 8;
  const clock = (k * 12000) >>> 0;
  for (let j = 0; j < 4; j++) b[27 + j] = (clock >>> (8 * j)) & 0xff;
  b[52] = 8;
  return b;
};
const data = (n, row, extra = {}) => ({
  rows: Array.from({ length: n }, (_, k) => row(k)),
  times: Array.from({ length: n }, (_, k) => k * 4000 + (k % 3) * 125),
  delays: Array.from({ length: n }, (_, k) => 180 + (k % 11) * 7),
  ...extra,
});
const count = (d, rowLen) => ({ reports: d.rows.length, reportsTotal: d.rows.length, rowLen, markers: d.markers?.length ?? 0, irregular: d.irregular?.length ?? 0 });

const valid = [];
// `decoded` c'è nei casi piccoli; negli altri basta l'impronta del payload.
function ok(name, header, d, { gzip = false, full = true } = {}) {
  const payload = payloadOf(d, header.rowLen);
  valid.push({
    name,
    base64: partOf(header, payload, { gzip }).toString('base64'),
    header,
    payloadSha256: createHash('sha256').update(payload).digest('hex'),
    ...(full ? { decoded: {
      rows: d.rows.map(r => Buffer.from(r).toString('hex')), times: d.times, delays: d.delays,
      markers: (d.markers ?? []).map(({ i, t, code, a = 0, b = 0, v = 0 }) => ({ i, t, code, a, b, v })),
      irregular: (d.irregular ?? []).map(({ i, t, id, bytes }) => ({ i, t, id, hex: Buffer.from(bytes).toString('hex') })),
    } } : {}),
  });
}

{
  const d = { rows: [[10, 20], [11, 19], [11, 21]], times: [0, 4000, 8000], delays: [150, 200, 90] };
  ok('two-byte rows from the specification, stored', headerOf({ ...count(d, 2) }), d);
  ok('the same part, gzip', headerOf({ ...count(d, 2) }), d, { gzip: true });
}
{
  const d = { rows: [], times: [], delays: [], markers: [{ i: 0, t: 0, code: 0x01, a: 1 }, { i: 0, t: 5_000_000, code: 0x02 }] };
  ok('no report at all', headerOf({ ...count(d, 1), end: 'no-reports', preflight: { stage: 'settle', reason: 'no-input', side: null, offset: null },
    event: forHeader('quick preflight with nulls') }), d);
}
{
  const d = {
    rows: [[1, 2, 3, 4], [255, 0, 3, 4], [0, 255, 3, 4], [0, 255, 3, 4]],
    times: [0, 4000, 4000, 3200], delays: [0, -40, 2_000_000, 12],
    markers: [{ i: 1, t: 4100, code: 0x10, a: 1, b: 0 }, { i: 2, t: 4200, code: 0x12, a: 1, b: 0, v: 0x83010101 },
      { i: 4, t: 9000, code: 0xfe, a: 255, b: 65535, v: 4294967295 }],
    irregular: [{ i: 1, t: 4050, id: 0x31, bytes: [1, 2, 3] }, { i: 4, t: 8000, id: 1, bytes: [] }, { i: 4, t: 8001, id: 1, bytes: new Array(128).fill(7) }],
  };
  ok('equal and backward times, unknown marker, irregular reports', headerOf({ ...count(d, 4), irregularDropped: 3, badTimes: 1, ordinal0: 4294967290 }), d, { gzip: true });
}
{
  const d = data(40, row63, { markers: [{ i: 30, t: 120_000, code: 0x01, a: 1 }, { i: 40, t: 165_000, code: 0x02 }] });
  ok('quick with its event', headerOf({ ...count(d, 63), pre: 30, event: forHeader('quick centered') }), d, { gzip: true });
  ok('quick with its event, stored', headerOf({ ...count(d, 63), pre: 30, event: forHeader('quick centered') }), d);
  ok('guided that sent nothing', headerOf({ ...count(d, 63), kind: 'guided', start: null, pre: 30, notStarted: 'far-start' }), d, { gzip: true });
  const range = forHeader('range incomplete');
  ok('range cut by a disconnection, unknown board', headerOf({ ...count(d, 63), kind: 'range', start: null, board: null, fw: null, pre: 30, end: 'disconnect',
    event: { ...range, board: null, fw: null } }), d, { gzip: true });
  ok('blocked quick, off center', headerOf({ ...count(d, 63), pre: 30, event: forHeader('quick preflight with nulls'),
    preflight: { stage: 'hold', reason: 'off-center', side: 'right', offset: 17.25 } }), d, { gzip: true });
}
{
  const first = data(12000, row63, { markers: [{ i: 2500, t: 10_000_000, code: 0x01, a: 2 }] });
  const common = { kind: 'guided', start: null, parts: 2, reportsTotal: 12001, rowLen: 63, pre: 2500, capped: true, skipped: 2, trace: 255, event: forHeader('guided disconnected') };
  ok('full first part of two', headerOf({ ...common, part: 0, reports: 12000, markers: 1, ordinal0: 500 }), first, { gzip: true, full: false });
  const last = { rows: [row63(12000)], times: [48_000_000], delays: [200], markers: [{ i: 12000, t: 47_999_990, code: 0x70 }, { i: 12001, t: 48_100_000, code: 0x02 }] };
  ok('one report left in the second part', headerOf({ ...common, part: 1, reports: 1, markers: 2, ordinal0: 12500 }), last, { gzip: true });
}
{
  const d = data(3, () => new Array(64).fill(0xab), { markers: Array.from({ length: 4096 }, (_, k) => ({ i: Math.min(3, k), t: k, code: 0x10, a: 2, b: k })) });
  ok('64-byte rows and the most markers', headerOf({ ...count(d, 64), markersDropped: 7 }), d, { gzip: true, full: false });
}

/* ------------------------------ casi non validi ------------------------------ */

const invalid = [];
const bad = (name, bytes) => invalid.push({ name, base64: bytes.toString('base64') });
const D = data(40, row63, { markers: [{ i: 30, t: 120_000, code: 0x01, a: 1 }] });
const H = headerOf({ ...count(D, 63), pre: 30, event: forHeader('quick centered') });
const P = payloadOf(D, 63);
const good = partOf(H, P);

bad('empty body', Buffer.alloc(0));
bad('shorter than the prefix', good.subarray(0, 19));
bad('wrong magic', partOf(H, P, { patch: { magic: 'SCRX' } }));
bad('container version 2', partOf(H, P, { patch: { version: 2 } }));
bad('unknown method', partOf(H, P, { patch: { method: 2 } }));
bad('header length 0', partOf(H, P, { patch: { H: 0 } }));
bad('header length above 16384', partOf(Buffer.concat([Buffer.from(JSON.stringify(H)), Buffer.alloc(16385, 0x20)]).subarray(0, 16385), P));
bad('body longer than declared', Buffer.concat([good, Buffer.from([0])]));
bad('body shorter than declared', good.subarray(0, good.length - 1));
bad('stored with Z different from U', partOf(H, P, { patch: { U: P.length + 1 } }));
bad('U does not match the counts', partOf(H, P.subarray(0, P.length - 1)));
bad('U above the limit', partOf(H, P, { gzip: true, patch: { U: 960_001 } }));
bad('wrong CRC, stored', partOf(H, P, { patch: { crc: crc32(P) ^ 1 } }));
bad('wrong CRC, gzip', partOf(H, P, { gzip: true, patch: { crc: crc32(P) ^ 1 } }));
bad('gzip expands past U', partOf(H, P, { sent: gzipSync(Buffer.alloc(5_000_000)), patch: { method: 1 } }));
bad('gzip shorter than U', partOf(H, P, { sent: gzipSync(P.subarray(0, 100)), patch: { method: 1 } }));
bad('gzip cut short', partOf(H, P, { sent: gzipSync(P).subarray(0, 60), patch: { method: 1 } }));
bad('not gzip', partOf(H, P, { sent: P, patch: { method: 1 } }));
bad('bytes after the gzip member', partOf(H, P, { sent: Buffer.concat([gzipSync(P), Buffer.from([1, 2, 3])]), patch: { method: 1 } }));
bad('two gzip members', partOf(H, P, { sent: Buffer.concat([gzipSync(P.subarray(0, 50)), gzipSync(P.subarray(50))]), patch: { method: 1 } }));
bad('header is not UTF-8', partOf(Buffer.concat([Buffer.from('{"v":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')]), P));
bad('header is not JSON', partOf(Buffer.from('{"v":1,'), P));
bad('header is an array', partOf(Buffer.from('[]'), P));
bad('header is null', partOf(Buffer.from('null'), P));

const withHeader = (name, over) => bad(name, partOf({ ...clone(H), ...over }, P, { gzip: true }));
for (const field of ['v', 'event', 'notStarted', 'ordinal0']) {
  const h = clone(H);
  delete h[field];
  bad(`missing field ${field}`, partOf(h, P, { gzip: true }));
}
withHeader('unknown field', { serial: 'E8475' });
withHeader('clock time field', { t: '2027-01-02T10:00:00Z' });
withHeader('header version 2', { v: 2 });
withHeader('scope 5', { scope: 5 });
withHeader('sid uppercase', { sid: '3F9A01BC' });
withHeader('board free text', { board: 'my controller' });
withHeader('kind not recorded', { kind: 'flash' });
withHeader('end free text', { end: 'closed' });
withHeader('row length 0', { rowLen: 0 });
withHeader('row length 65', { rowLen: 65 });
withHeader('fractional count', { badTimes: 1.5 });
withHeader('trace 256', { trace: 256 });
withHeader('part not below parts', { part: 1 });
withHeader('parts do not match the total', { parts: 2 });
withHeader('reports do not match the part', { reportsTotal: 41 });
withHeader('pre above the total', { pre: 41 });
withHeader('quick without a start', { start: null });
withHeader('invalid v2 event', { event: { ...H.event, serial: 'E8475' } });
withHeader('event is an array', { event: [] });
withHeader('event of another visit', { event: { ...H.event, sid: '00000000' } });
withHeader('event of another board', { event: { ...H.event, board: 'BDM-040' } });
withHeader('event of another firmware', { event: { ...H.event, fw: null } });
withHeader('event of another kind', { event: forHeader('guided disconnected') });
withHeader('notStarted on a quick', { event: null, notStarted: 'moving' });
withHeader('notStarted with an event', { kind: 'guided', start: null, event: forHeader('guided disconnected'), notStarted: 'moving' });
withHeader('start on a guided', { kind: 'guided', event: null });
withHeader('preflight on a guided', { kind: 'guided', start: null, event: null, preflight: { stage: 'settle', reason: 'moving', side: null, offset: null } });
withHeader('preflight with an unknown field', { preflight: { stage: 'settle', reason: 'moving', side: null, offset: null, text: 'x' } });
withHeader('preflight offset above 200', { preflight: { stage: 'settle', reason: 'off-center', side: 'left', offset: 201 } });
{
  const d = { ...D, irregular: [{ i: 1, t: 0, id: 1, bytes: [1, 2, 3] }] };
  const h = headerOf({ ...count(d, 63), pre: 30 });
  const p = payloadOf(d, 63);
  const lying = Buffer.from(p);
  lying[lying.length - 3 - 3] = 200; // lunghezza dichiarata oltre i byte presenti
  bad('irregular report longer than its bytes', partOf(h, lying));
  const long = { ...D, irregular: [{ i: 1, t: 0, id: 1, bytes: new Array(129).fill(1) }] };
  bad('irregular report of 129 bytes', partOf(headerOf({ ...count(long, 63), pre: 30 }), payloadOf(long, 63)));
  bad('fewer irregular reports than declared', partOf({ ...h, irregular: 2 }, p));
}

const text = `${JSON.stringify({
  description: 'Synthetic contract fixtures for POST /api/calib/v2/traces (docs/raw-traces.md). Copied verbatim to server/calib-telemetry/contract. Each base64 is one whole request body. Valid cases also give the header, the SHA-256 of the uncompressed payload and, when small, the decoded content (rows in hex, times in microseconds). Every invalid case must be refused with 400. No byte comes from a real controller.',
  valid, invalid,
}, null, 1)}\n`;
for (const dir of [HERE, SERVER]) fs.writeFileSync(new URL('traces-v1.fixtures.json', dir), text);
fs.copyFileSync(new URL('traces-v1.schema.json', HERE), new URL('traces-v1.schema.json', SERVER));
console.log(`${valid.length} valid, ${invalid.length} invalid, ${text.length} bytes`);
for (const name of ['traces-v1.schema.json', 'traces-v1.fixtures.json']) {
  console.log(`${createHash('sha256').update(fs.readFileSync(new URL(name, HERE))).digest('hex')}  ${name}`);
}
