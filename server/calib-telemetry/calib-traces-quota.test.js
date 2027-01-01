'use strict';

// Quote delle tracce grezze con tetti piccoli: per IP (minuto, giorno, byte),
// di tutti al giorno, cartella, corpi letti insieme, tempo massimo. La
// configurazione si legge al require: processo suo (node --test).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'calib-traces-quota-'));
const TRACES_DIR = path.join(TMP_DIR, 'tr');
Object.assign(process.env, {
  DATA_PATH: path.join(TMP_DIR, 'sessions.jsonl'),
  DATA_V2_PATH: path.join(TMP_DIR, 'events-v2.jsonl'),
  TRACES_DIR,
  TRACES_DIR_LIMIT: '3000000',
  TRACES_DAILY_MAX_BYTES: '2000000',
  TRACES_IP_MINUTE_MAX: '3',
  TRACES_IP_DAY_MAX: '5',
  TRACES_IP_DAY_MAX_BYTES: '1500000',
  TRACES_MAX_READING: '2',
  TRACES_BODY_TIMEOUT_MS: '800',
  PORT: '0',
  NODE_ENV: 'test',
});
const { app, cleanupTraces, pruneRateLimits } = require('./server');

const DAY = 86_400_000;
let synth;
let part;
let server;
let port;
let ipCounter = 0;
const nextIp = () => `10.51.${(++ipCounter >> 8) & 0xff}.${ipCounter & 0xff}`;
const file = (daysAgo = 0) => path.join(TRACES_DIR, `${new Date(Date.now() - daysAgo * DAY).toISOString().slice(0, 10)}.sctp`);

test.before(async () => {
  synth = await import('../../ops/calib-telemetry/trace-synth.mjs');
  [part] = synth.synthTrace({ total: 40 }).parts;
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => { ({ port } = server.address()); resolve(); });
  });
});
test.after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});
test.beforeEach(() => {
  fs.rmSync(TRACES_DIR, { recursive: true, force: true });
  cleanupTraces();
});

const post = (body = part, ip = nextIp()) => fetch(`http://127.0.0.1:${port}/api/calib/v2/traces`, {
  method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Forwarded-For': ip }, body,
});
// Una richiesta che dichiara `length` e manda solo l'inizio. Ritorna { res, close }
// quando il server l'ha già ammessa (100-continue), senza attese a tempo.
async function slow(length, { ip = nextIp(), send = 10 } = {}) {
  let req;
  const res = new Promise((resolve) => {
    const headers = { 'Content-Type': 'application/octet-stream', 'X-Forwarded-For': ip, Expect: '100-continue' };
    if (length !== null) headers['Content-Length'] = length;
    req = http.request({ port, host: '127.0.0.1', method: 'POST', path: '/api/calib/v2/traces', headers }, (r) => {
      r.resume();
      resolve({ status: r.statusCode, headers: r.headers });
    });
    req.on('error', () => resolve(null));
    req.flushHeaders();
  });
  await new Promise(resolve => req.once('continue', resolve));
  req.write(Buffer.alloc(send));
  return { res, close: () => req.destroy() };
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const detail = async res => (await res.json()).detail;

test('per IP al minuto: il quarto è 429, anche se i primi erano sbagliati', async () => {
  const ip = nextIp();
  assert.equal((await post(part, ip)).status, 204);
  assert.equal((await post(Buffer.from('x'), ip)).status, 400);
  assert.equal((await post(part, ip)).status, 204);
  const res = await post(part, ip);
  assert.equal(res.status, 429);
  const retry = Number(res.headers.get('retry-after'));
  assert.ok(retry > 0 && retry <= 60);
  assert.match(await detail(res), /3 trace parts .* each minute, and 5 parts or 1\.5 MB each day/);
  assert.equal((await post()).status, 204, 'another address');
});

test('per IP al giorno: cinque parti, e la pulizia periodica non le dimentica', async (t) => {
  const ip = nextIp();
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  for (let i = 0; i < 5; i++) {
    assert.equal((await post(part, ip)).status, 204, String(i));
    t.mock.timers.setTime(now + (i + 1) * 61_000);
  }
  pruneRateLimits();
  const res = await post(part, ip);
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get('retry-after')) > 80_000);
  // Il file è di un giorno solo se la mezzanotte UTC non è passata: qui conta la quota.
  t.mock.timers.setTime(now + DAY + 400_000);
  assert.equal((await post(part, ip)).status, 204);
});

test('byte per IP: si prenotano prima di leggere, così richieste insieme non li superano', async () => {
  const ip = nextIp();
  const a = await slow(900_000, { ip });
  const res = await post(Buffer.alloc(700_000), ip);
  assert.equal(res.status, 429, '900,000 announced + 700,000 > 1.5 MB');
  assert.equal((await post(Buffer.alloc(500_000), ip)).status, 400, 'this one fits');
  a.close();
  const other = nextIp();
  const c = await slow(null, { ip: other }); // senza lunghezza vale 1 MB
  assert.equal((await post(Buffer.alloc(600_000), other)).status, 429);
  c.close();
});

test('quota di tutti: 507 con Retry-After a mezzanotte, mai superata nemmeno da richieste insieme', async () => {
  const [big] = synth.synthTrace({ total: 4000 }).parts;
  const size = 4 + big.length;
  const fit = Math.floor(2_000_000 / size);
  assert.ok(fit >= 3, String(size));
  const statuses = [];
  for (let sent = 0; sent < fit + 4; sent += 2) statuses.push(...(await Promise.all([post(big), post(big)])).map(r => r.status));
  assert.equal(statuses.filter(s => s === 204).length, fit);
  assert.equal(fs.statSync(file()).size, fit * size);
  const res = await post(big);
  assert.equal(res.status, 507);
  const toMidnight = Math.ceil((Math.floor(Date.now() / DAY) * DAY + DAY - Date.now()) / 1000);
  assert.ok(Math.abs(Number(res.headers.get('retry-after')) - toMidnight) <= 2);
  assert.equal(res.headers.get('ratelimit'), null, 'refused before the per-IP quota');
  cleanupTraces(); // come un riavvio
  assert.equal((await post(big)).status, 507);
});

test('cartella piena: 507 senza Retry-After; avviso nel log una volta', async () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (...a) => { warnings.push(a.join(' ')); };
  try {
    fs.mkdirSync(TRACES_DIR, { recursive: true });
    fs.writeFileSync(file(3), Buffer.alloc(2_999_990));
    cleanupTraces();
    cleanupTraces();
    const res = await post();
    assert.equal(res.status, 507);
    assert.equal(res.headers.get('retry-after'), null);
    assert.match(await detail(res), /configured capacity/);
  } finally { console.warn = original; }
  assert.deepEqual(warnings, ['[calib-telemetry] trace store above 80% of its cap: 3.0 of 3.0 MB']);
});

test('corpi lenti: al massimo due insieme, poi 503; dopo il tempo massimo 408 e il posto si libera', async () => {
  const a = await slow(1000);
  const b = await slow(1000);
  const busy = await post();
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get('retry-after'), '30');
  assert.equal((await a.res).status, 408);
  assert.equal((await b.res).status, 408);
  assert.equal((await post()).status, 204);
  a.close(); b.close();
});

test('chi chiude a metà libera il posto', async () => {
  const a = await slow(1000);
  const b = await slow(1000);
  a.close(); b.close();
  let status = 503;
  for (let i = 0; i < 20 && status === 503; i++) { await wait(10); ({ status } = await post()); }
  assert.equal(status, 204);
  assert.equal(fs.statSync(file()).size, 4 + part.length);
});
