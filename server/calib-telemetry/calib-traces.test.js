'use strict';

// Test delle tracce grezze (POST /api/calib/v2/traces, docs/raw-traces.md):
// contratto, byte salvati identici, permessi, conservazione, coda spezzata,
// corpi casuali, bombe, privacy. Le quote con tetti piccoli stanno in
// calib-traces-quota.test.js. Solo dati sintetici.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'calib-traces-test-'));
process.env.DATA_PATH = path.join(TMP_DIR, 'sessions.jsonl');
process.env.DATA_V2_PATH = path.join(TMP_DIR, 'events-v2.jsonl');
delete process.env.TRACES_DIR; // il default deve stare accanto ai JSONL
process.env.PORT = '0';
process.env.NODE_ENV = 'test';

const { app, cleanupTraces, TRACES_DIR } = require('./server');
const { validateTracePart, TRACES_SCHEMA } = require('./traces');
const { createInProcessFetch } = require('./in-process-fetch');

const CONTRACT_DIR = path.join(__dirname, 'contract');
const SCHEMA_TEXT = fs.readFileSync(path.join(CONTRACT_DIR, 'traces-v1.schema.json'), 'utf8');
const FIXTURES_TEXT = fs.readFileSync(path.join(CONTRACT_DIR, 'traces-v1.fixtures.json'), 'utf8');
const FIXTURES = JSON.parse(FIXTURES_TEXT);
const EVENTS = JSON.parse(fs.readFileSync(path.join(CONTRACT_DIR, 'events-v2.fixtures.json'), 'utf8'));
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const bytesOf = f => Buffer.from(f.base64, 'base64');

// Stessi valori in test/trace-contract.test.js.
const CONTRACT_SHA256 = {
  schema: 'a15940d313dd40476885677c0fcc11d21fd59e7b99bcb580672b1a87899b7c41',
  fixtures: '4edfc45b2a2b5631e658d053266a1cdae0b1a74e5763c1b0190187723e30ff1d',
};
const URL_PATH = '/api/calib/v2/traces';
const DAY = 86_400_000;
const today = () => new Date().toISOString().slice(0, 10);
const dayFile = (name = today()) => path.join(TRACES_DIR, `${name}.sctp`);
const IN_PROCESS = process.env.CALIB_TEST_IN_PROCESS === '1';

let synth;
let server;
let baseUrl;
let testFetch = fetch;
let ipCounter = 0;

test.before(async () => {
  synth = await import('../../ops/calib-telemetry/trace-synth.mjs');
  if (IN_PROCESS) {
    testFetch = createInProcessFetch(app);
    baseUrl = 'http://127.0.0.1:0';
    return;
  }
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

test.beforeEach(() => {
  fs.rmSync(TRACES_DIR, { recursive: true, force: true });
  cleanupTraces();
});

function nextIp() {
  ipCounter += 1;
  return `10.50.${(ipCounter >> 8) & 0xff}.${ipCounter & 0xff}`;
}
const post = (body, { ip = nextIp(), headers = {} } = {}) => testFetch(`${baseUrl}${URL_PATH}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/octet-stream', 'X-Forwarded-For': ip, ...headers },
  body,
});
async function assertProblem(res, status, code) {
  const text = await res.text();
  assert.equal(res.status, status, text);
  assert.match(res.headers.get('content-type') || '', /^application\/problem\+json\b/);
  const problem = JSON.parse(text);
  assert.equal(problem.code, code);
  assert.equal(problem.error, problem.detail);
  return problem;
}
const stored = (name) => (fs.existsSync(dayFile(name)) ? fs.readFileSync(dayFile(name)) : Buffer.alloc(0));
const records = parts => Buffer.concat(parts.map(synth.dayRecord));
async function captureLogs(run) {
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(original)) console[k] = (...a) => { lines.push(a.join(' ')); };
  try { await run(); } finally { Object.assign(console, original); }
  return lines;
}

test('contratto: impronte fissate', () => {
  assert.equal(sha256(SCHEMA_TEXT), CONTRACT_SHA256.schema);
  assert.equal(sha256(FIXTURES_TEXT), CONTRACT_SHA256.fixtures);
  assert.deepEqual(TRACES_SCHEMA, JSON.parse(SCHEMA_TEXT));
});

test('contratto: la componente OpenAPI è lo schema dell\'intestazione', () => {
  const { NAMING, openapiComponentsFromSchema } = require('./contract/openapi-components');
  const { $schema, $id, ...root } = TRACES_SCHEMA;
  assert.deepEqual(openapiComponentsFromSchema(TRACES_SCHEMA, NAMING.traces), { RawTraceHeaderV1: root });
});

test('fixture valide: 204 e byte salvati identici, in ordine, in un file 600 dentro una cartella 700', async () => {
  const parts = FIXTURES.valid.map(bytesOf);
  for (const [i, part] of parts.entries()) {
    const res = await post(part);
    assert.equal(res.status, 204, `${FIXTURES.valid[i].name}: ${await res.text()}`);
  }
  assert.ok(stored().equals(records(parts)));
  assert.equal(fs.statSync(dayFile()).mode & 0o777, 0o600);
  assert.equal(fs.statSync(TRACES_DIR).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(TRACES_DIR), [`${today()}.sctp`]);
  assert.equal(path.dirname(TRACES_DIR), TMP_DIR);
});

test('fixture invalide: 400 e niente su disco', async () => {
  for (const f of FIXTURES.invalid) {
    const problem = await assertProblem(await post(bytesOf(f)), 400, 'invalid_request');
    assert.match(problem.detail, /^\$/, f.name);
  }
  assert.equal(fs.existsSync(TRACES_DIR), false);
});

test('l\'evento incorporato passa dal contratto v2 e deve essere della stessa visita', () => {
  for (const { name, event } of EVENTS.valid.filter(f => ['quick', 'guided', 'range'].includes(f.event.type))) {
    const { parts: [part] } = synth.synthTrace({ kind: event.type, sid: event.sid, event });
    assert.equal(validateTracePart(part), null, name);
  }
  const { event } = EVENTS.valid.find(f => f.event.type === 'quick');
  const bad = { ...event, outcome: 'x' };
  const { parts: [part] } = synth.synthTrace({ sid: event.sid, event: bad });
  assert.equal(validateTracePart(part), '$.event.outcome: is not an allowed value');
});

test('origine, tipo e codifica si controllano prima di leggere', async () => {
  const { parts: [part] } = synth.synthTrace();
  await assertProblem(await post(part, { headers: { Origin: 'https://example.test' } }), 403, 'origin_not_allowed');
  await assertProblem(await post(part, { headers: { Origin: 'null' } }), 403, 'origin_not_allowed');
  await assertProblem(await post(part, { headers: { 'Content-Type': 'application/json' } }), 415, 'unsupported_media_type');
  await assertProblem(await post(part, { headers: { 'Content-Encoding': 'gzip' } }), 415, 'unsupported_media_type');
  const ok = await post(part, { headers: { Origin: 'https://martino-vigiani.github.io' } });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://martino-vigiani.github.io');
  assert.match(ok.headers.get('ratelimit-policy'), /^"calibration-traces";q=20;w=60$/);
  const preflight = await testFetch(`${baseUrl}${URL_PATH}`, { method: 'OPTIONS', headers: { Origin: 'https://martino-vigiani.github.io' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type');
});

test('la parte più grande possibile passa anche senza compressione; 1.000.001 byte no', async () => {
  const markers = Array.from({ length: 4096 }, (_, i) => ({ i, t: i, code: 1 }));
  const irregular = Array.from({ length: 32 }, (_, i) => ({ i, t: i, id: 0x31, bytes: new Uint8Array(128).fill(i) }));
  const { parts: [part] } = synth.synthTrace({ total: 12_000, rowLen: 64, markers, irregular, method: 0 });
  assert.ok(part.length < 1_000_000, String(part.length));
  assert.equal((await post(part)).status, 204);
  await assertProblem(await post(Buffer.alloc(1_000_001)), 413, 'payload_too_large');
  await assertProblem(await post(Buffer.alloc(1_000_000)), 400, 'invalid_request');
  assert.ok(stored().equals(records([part])));
});

test('corpo a pezzi oltre il tetto: 413 mentre si legge', { skip: IN_PROCESS }, async () => {
  let sent = 0;
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${URL_PATH}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Forwarded-For': nextIp() },
    }, (res) => { res.resume(); resolve(res.statusCode); req.destroy(); });
    req.on('error', (e) => { if (!req.destroyed) reject(e); });
    // Mai un end(): senza il tetto durante la lettura non risponderebbe.
    const more = () => { if (!req.destroyed && sent < 12_000_000) { sent += 65_536; req.write(Buffer.alloc(65_536), more); } };
    more();
  });
  assert.equal(status, 413);
});

test('bomba: l\'uscita si ferma a U', () => {
  const event = null;
  const header = { ...JSON.parse(bodyHeader(synth.synthTrace().parts[0])), event };
  const fixed = header.reports * (header.rowLen + 8) + 16 * header.markers;
  const bomb = zlib.gzipSync(Buffer.alloc(900_000_000 / 10)); // 90 MB → ~90 KB
  const part = synth.encodeContainer(header, Buffer.alloc(fixed), { over: { stored: bomb } });
  const before = process.memoryUsage().arrayBuffers;
  assert.equal(validateTracePart(part), '$payload: does not decompress to its declared length');
  assert.ok(process.memoryUsage().arrayBuffers - before < 5_000_000);
});
function bodyHeader(part) { return part.subarray(20, 20 + part.readUInt16LE(6)).toString('utf8'); }

test('gzip: nessun nome, commento, secondo membro o coda', () => {
  const { parts: [part] } = synth.synthTrace();
  const H = part.readUInt16LE(6);
  const gz = part.subarray(20 + H);
  const payload = zlib.gunzipSync(gz);
  const again = stored_ => synth.encodeContainer(part.subarray(20, 20 + H), payload, { over: { stored: stored_ } });
  assert.equal(validateTracePart(again(gz)), null);
  const named = Buffer.concat([gz.subarray(0, 3), Buffer.from([8]), gz.subarray(4, 10), Buffer.from('name\0'), gz.subarray(10)]);
  assert.ok(zlib.gunzipSync(named).equals(payload), 'zlib accepts it');
  for (const bad of [named, Buffer.concat([gz, zlib.gzipSync('')]), Buffer.concat([gz, Buffer.alloc(3)]), gz.subarray(0, -1)]) {
    assert.match(validateTracePart(again(bad)), /^\$payload: does not decompress/);
  }
});

test('corpi casuali: mai un 5xx, e si salva solo ciò che è valido', async () => {
  const r = synth.rng(20270101);
  const seeds = [synth.synthTrace().parts[0], synth.synthTrace({ method: 0, kind: 'range', total: 3 }).parts[0], bytesOf(FIXTURES.valid[3])];
  const saved = [];
  for (let n = 0; n < 1500; n++) {
    let b = Buffer.from(seeds[n % seeds.length]);
    const flips = 1 + Math.floor(r() * 3);
    for (let k = 0; k < flips; k++) {
      // metà delle volte nel prefisso e all'inizio dell'intestazione
      const at = Math.floor(r() * (r() < 0.5 ? 24 : b.length));
      b[at] = Math.floor(r() * 256);
    }
    if (r() < 0.15) b = b.subarray(0, Math.floor(r() * b.length));
    if (r() < 0.1) b = Buffer.concat([b, crypto.randomBytes(Math.floor(r() * 40))]);
    const res = await post(b);
    const expected = validateTracePart(b);
    assert.equal(res.status, expected === null ? 204 : 400, `${n}: ${expected}`);
    await res.arrayBuffer();
    if (expected === null) saved.push(b);
  }
  assert.ok(stored().equals(records(saved)));
});

test('privacy: niente IP, orari o intestazioni nei record e nel log; nessuna riga per le richieste', async () => {
  const { parts: [part] } = synth.synthTrace();
  const logs = await captureLogs(async () => {
    const headers = { 'User-Agent': 'SecretBrowser/9', Referer: 'https://example.test/x' };
    assert.equal((await post(part, { ip: '203.0.113.77', headers })).status, 204);
    assert.equal((await post(Buffer.from('203.0.113.77'), { ip: '203.0.113.77', headers })).status, 400);
    assert.equal((await post(Buffer.alloc(1_000_001), { ip: '203.0.113.77' })).status, 413);
  });
  assert.deepEqual(logs, []);
  assert.ok(stored().equals(records([part])), 'the record is exactly length + sent bytes');
});

test('conservazione: 365 giorni dal nome del file; il resto non si tocca', async () => {
  fs.mkdirSync(TRACES_DIR, { recursive: true });
  const ago = d => new Date(Date.now() - d * DAY).toISOString().slice(0, 10);
  const write = name => fs.writeFileSync(path.join(TRACES_DIR, name), 'x'.repeat(10));
  const gone = [`${ago(365)}.sctp`, `${ago(366)}.sctp`, '2001-02-28.sctp'];
  const kept = [`${ago(364)}.sctp`, `${ago(1)}.sctp`, '2001-02-30.sctp', '2001-02-28.sctp.bak', '2001-02-28.jsonl', 'notes.txt'];
  [...gone, ...kept].forEach(write);
  fs.symlinkSync('notes.txt', path.join(TRACES_DIR, '2001-01-01.sctp'));
  fs.mkdirSync(path.join(TRACES_DIR, '2001-01-02.sctp'));
  // il mtime non conta: una copia di oggi di un giorno vecchio si cancella lo stesso
  const logs = await captureLogs(() => { assert.equal(cleanupTraces(), gone.length); });
  assert.deepEqual(fs.readdirSync(TRACES_DIR).sort(), [...kept, '2001-01-01.sctp', '2001-01-02.sctp'].sort());
  assert.deepEqual(logs, ['[calib-telemetry] removed 3 trace file(s) older than 365 days']);
  const health = await (await testFetch(`${baseUrl}/health`)).json();
  assert.equal(health.traceDays, 2);
  assert.equal(health.traceBytes, 20);
});

test('coda spezzata: all\'avvio si toglie solo il pezzo incompleto, e si riparte allineati', async () => {
  const a = synth.synthTrace({ trace: 0 }).parts[0];
  const b = synth.synthTrace({ trace: 1 }).parts[0];
  fs.mkdirSync(TRACES_DIR, { recursive: true });
  for (const torn of [1, 3, 4, 10, 24, 200, b.length + 3]) {
    fs.writeFileSync(dayFile(), Buffer.concat([records([a]), records([b]).subarray(0, torn)]));
    const logs = await captureLogs(() => cleanupTraces());
    assert.deepEqual(logs, [`[calib-telemetry] removed a torn trace record (${torn} bytes)`]);
    assert.ok(stored().equals(records([a])), String(torn));
    assert.equal((await post(b)).status, 204);
    assert.ok(stored().equals(records([a, b])));
  }
  // zeri in coda, come dopo un blackout
  fs.writeFileSync(dayFile(), Buffer.concat([records([a]), Buffer.alloc(200_000)]));
  await captureLogs(() => cleanupTraces());
  assert.ok(stored().equals(records([a])));
});

test('un pezzo rovinato in mezzo non fa perdere i record dopo', async () => {
  const [a, b, c] = [0, 1, 2].map(trace => synth.synthTrace({ trace }).parts[0]);
  fs.mkdirSync(TRACES_DIR, { recursive: true });
  for (const junk of [7, 65_536 - 24, 65_536, 150_000]) {
    const file = Buffer.concat([records([a]), Buffer.alloc(junk, 'SCRT'), records([b]), records([c]).subarray(0, 50)]);
    fs.writeFileSync(dayFile(), file);
    await captureLogs(() => cleanupTraces());
    assert.ok(stored().equals(file.subarray(0, file.length - 50)), String(junk));
    const health = await (await testFetch(`${baseUrl}/health`)).json();
    assert.equal(health.tracePartsToday, 2);
  }
});

test('file di oggi toccato da fuori mentre il server gira', async () => {
  const [a, b] = [0, 1].map(trace => synth.synthTrace({ trace }).parts[0]);
  assert.equal((await post(a)).status, 204);
  fs.appendFileSync(dayFile(), 'spezzato');
  await captureLogs(async () => { assert.equal((await post(b)).status, 204); });
  assert.ok(stored().equals(records([a, b])));
  fs.rmSync(TRACES_DIR, { recursive: true });
  assert.equal((await post(b)).status, 204);
  assert.ok(stored().equals(records([b])));
  const health = await (await testFetch(`${baseUrl}/health`)).json();
  assert.deepEqual([health.traceDays, health.traceBytes, health.tracePartsToday, health.traceBytesToday], [1, 4 + b.length, 1, 4 + b.length]);
});

test('disco che non scrive: 500 senza percorsi nel log, 507 se è pieno; il file torna com\'era', async () => {
  const [a, b] = [0, 1].map(trace => synth.synthTrace({ trace }).parts[0]);
  assert.equal((await post(a)).status, 204);
  const original = fs.appendFileSync;
  for (const [code, status, problem] of [['EIO', 500, 'internal_error'], ['ENOSPC', 507, 'storage_capacity_reached']]) {
    fs.appendFileSync = (fd, data) => {
      fs.writeSync(fd, data, 0, 100);
      throw Object.assign(new Error(`${code}: ${TRACES_DIR}`), { code });
    };
    try {
      const logs = await captureLogs(async () => { await assertProblem(await post(b), status, problem); });
      assert.deepEqual(logs, [`[calib-telemetry] trace write error: ${code}`]);
    } finally { fs.appendFileSync = original; }
    assert.ok(stored().equals(records([a])), 'nothing of the failed part stays');
  }
  assert.equal((await post(b)).status, 204);
  assert.ok(stored().equals(records([a, b])));
});

test('percorsi: il nome del file non dipende dalla richiesta; gli altri indirizzi e metodi sono 404', async () => {
  const { parts: [part] } = synth.synthTrace();
  for (const suffix of ['/../x', '/%2e%2e%2fx', '/2001-01-01.sctp']) {
    const res = await testFetch(`${baseUrl}${URL_PATH}${suffix}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Forwarded-For': nextIp() }, body: part,
    });
    assert.equal(res.status, 404, suffix);
  }
  assert.equal((await testFetch(`${baseUrl}${URL_PATH}`)).status, 404);
  assert.equal(fs.existsSync(TRACES_DIR), false);
});

test('/api/calib/health resta minimale', async () => {
  assert.equal((await post(synth.synthTrace().parts[0])).status, 204);
  assert.deepEqual(await (await testFetch(`${baseUrl}/api/calib/health`)).json(), { status: 'ok' });
});
