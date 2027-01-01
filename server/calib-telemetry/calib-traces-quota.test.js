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
const net = require('node:net');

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
  TRACES_MAX_READING: '3',
  TRACES_IP_MAX_READING: '2',
  TRACES_BODY_TIMEOUT_MS: '800',
  PORT: '0',
  NODE_ENV: 'test',
});
// Gli intervalli che il server avvia da sé, per provarli senza aspettare un giorno.
const intervals = [];
const { setInterval: realSetInterval } = global;
global.setInterval = (fn, ms, ...args) => {
  intervals.push({ fn, ms });
  return realSetInterval(fn, ms, ...args);
};
const { app, checkTraceRateLimit, cleanupTraces, pruneRateLimits } = require('./server');
global.setInterval = realSetInterval;
const { createTraceStore } = require('./traces');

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
// quando il server l'ha già ammessa (100-continue), senza attese a tempo; `end`
// manda il resto.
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
  if (send) req.write(Buffer.alloc(send));
  return { res, close: () => req.destroy(), end: body => req.end(body) };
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

test('dietro Cloudflare la quota è del visitatore, non del nodo', async () => {
  const [a, b] = [nextIp(), nextIp()];
  for (let i = 0; i < 3; i++) assert.equal((await post(part, `${a}, 172.71.0.${i}`)).status, 204);
  assert.equal((await post(part, `${a}, 2400:cb00:1::5`)).status, 429, 'same visitor, another node');
  assert.equal((await post(part, `${nextIp()}, ${a}, 172.71.0.1`)).status, 429, 'an address written by the client');
  assert.equal((await post(part, `${b}, 172.71.0.1`)).status, 204, 'another visitor, same node');
  // Solo il salto subito dopo nginx: un indirizzo di Cloudflare più a sinistra è un client.
  for (let i = 0; i < 3; i++) assert.equal((await post(part, `${nextIp()}, 104.16.0.1, 172.71.0.1`)).status, 204);
  assert.equal((await post(part, `${nextIp()}, 104.16.0.1, 172.71.0.1`)).status, 429);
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

test('corpi lenti: al massimo tre insieme, poi 503; dopo il tempo massimo 408 e il posto si libera', async () => {
  const a = await slow(1000);
  const b = await slow(1000);
  const c = await slow(1000);
  const busy = await post();
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get('retry-after'), '30');
  assert.equal((await a.res).status, 408);
  assert.equal((await b.res).status, 408);
  assert.equal((await c.res).status, 408);
  assert.equal((await post()).status, 204);
  a.close(); b.close(); c.close();
});

test('chi chiude a metà libera il posto', async () => {
  const a = await slow(1000);
  const b = await slow(1000);
  const c = await slow(1000);
  a.close(); b.close(); c.close();
  let status = 503;
  for (let i = 0; i < 20 && status === 503; i++) { await wait(10); ({ status } = await post()); }
  assert.equal(status, 204);
  assert.equal(fs.statSync(file()).size, 4 + part.length);
});

test('corpi lenti dallo stesso indirizzo: il terzo è 503, gli altri visitatori passano', async () => {
  const net64 = '2001:db8:5:1';
  const a = await slow(1000, { ip: `${net64}::1` });
  const b = await slow(1000, { ip: `${net64}:ffff::2` });
  const busy = await post(part, `${net64}::3`);
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get('retry-after'), '30');
  assert.equal((await post()).status, 204);
  assert.equal((await a.res).status, 408);
  assert.equal((await b.res).status, 408);
  assert.equal((await post(part, '2001:db8:5:2::1')).status, 204);
  const other = '2001:db8:5:3::1';
  (await slow(1000, { ip: other })).close();
  await wait(50);
  const held = await slow(1000, { ip: other });
  assert.equal((await post(part, other)).status, 204, 'the closed one gave its place back');
  held.close();
});

test('la quota è di un /64 per gli IPv6, e un IPv4 scritto come IPv6 è lo stesso IPv4', async () => {
  const statuses = async (ips) => {
    const out = [];
    for (const ip of ips) out.push((await post(part, ip)).status);
    return out;
  };
  assert.deepEqual(await statuses(['2001:db8:0:7::1', '2001:DB8::7:0:0:0:2', '2001:0db8:0000:0007:ffff:ffff:ffff:ffff', '2001:db8:0:7::4', '2001:db8:0:8::1']),
    [204, 204, 204, 429, 204]);
  assert.deepEqual(await statuses(['10.99.1.2', '::ffff:10.99.1.2', '::ffff:a63:102', '::FFFF:10.99.1.2', '::ffff:10.99.1.3']),
    [204, 204, 204, 429, 204]);
});

test('un corpo rifiutato si legge fino in fondo prima di rispondere', async () => {
  // Chi risponde a metà e chiude fa vedere al browser un errore di rete, non il 413 o il 415.
  for (const [type, length, status] of [['application/octet-stream', 1_500_000, 413], ['text/plain', 50_000, 415]]) {
    const socket = net.connect(port, '127.0.0.1');
    let received = '';
    socket.on('data', (d) => { received += d; });
    socket.write(`POST /api/calib/v2/traces HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: ${nextIp()}\r\nContent-Type: ${type}\r\nContent-Length: ${length}\r\n\r\n`);
    socket.write(Buffer.alloc(1000));
    await wait(150);
    assert.equal(received, '', `${status} sent before the body ended`);
    socket.write(Buffer.alloc(length - 1000));
    for (let i = 0; i < 100 && !received; i++) await wait(10);
    assert.match(received, new RegExp(`^HTTP/1.1 ${status} `));
    socket.destroy();
  }
});

test('quota di tutti: due parti ammesse insieme, posto per una: la seconda è 507', async () => {
  const [big] = synth.synthTrace({ total: 4000 }).parts;
  const size = 4 + big.length;
  for (let left = Math.floor(2_000_000 / size) - 1; left > 0; left--) assert.equal((await post(big)).status, 204);
  const a = await slow(big.length, { send: 0 });
  const b = await slow(big.length, { send: 0 }); // qui il posto c'è ancora
  a.end(big);
  assert.equal((await a.res).status, 204);
  b.end(big);
  const res = await b.res;
  assert.equal(res.status, 507);
  assert.ok(Number(res.headers['retry-after']) > 0);
  assert.ok(fs.statSync(file()).size <= 2_000_000);
});

test('archivio: a mezzanotte UTC il file, la quota e i conteggi ricominciano', () => {
  const dir = path.join(TMP_DIR, 'roll');
  const store = createTraceStore({ dir, dirLimit: 1e6, dailyLimit: 250, maxAgeDays: 365 });
  const midnight = Date.parse('2027-03-02T00:00:00Z');
  const body = Buffer.alloc(200, 7);
  store.cleanup(midnight - 5);
  assert.equal(store.append(body, midnight - 2), null);
  const full = store.append(body, midnight - 1);
  assert.ok(full, 'the daily quota is checked again when writing');
  assert.equal(store.append(body, midnight), null, 'a new day');
  assert.deepEqual(store.figures(midnight), { traceDays: 2, traceBytes: 408, tracePartsToday: 1, traceBytesToday: 204 });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['2027-03-01.sctp', '2027-03-02.sctp']);
});

test('pulizia: una volta al giorno, senza richieste', () => {
  fs.mkdirSync(TRACES_DIR, { recursive: true });
  fs.writeFileSync(file(400), 'x');
  const daily = intervals.filter(i => i.ms === DAY);
  for (const { fn } of daily) fn();
  assert.equal(fs.existsSync(file(400)), false);
});

test('pulizia: un file che non si cancella resta nei totali e non ferma gli altri', async (t) => {
  fs.mkdirSync(TRACES_DIR, { recursive: true });
  fs.writeFileSync(file(500), Buffer.alloc(1000));
  fs.writeFileSync(file(400), 'x');
  fs.writeFileSync(file(3), Buffer.alloc(2_998_990));
  const { unlinkSync } = fs;
  t.mock.method(fs, 'unlinkSync', (f) => {
    if (f === file(500)) throw Object.assign(new Error('no'), { code: 'EPERM' });
    return unlinkSync(f);
  });
  const errors = [];
  t.mock.method(console, 'error', (...a) => { errors.push(a.join(' ')); });
  t.mock.method(console, 'warn', () => {});
  assert.equal(cleanupTraces(), 1);
  assert.deepEqual(errors, ['[calib-telemetry] traces cleanup error: EPERM']);
  assert.deepEqual(fs.readdirSync(TRACES_DIR), [file(500), file(3)].map(f => path.basename(f)));
  assert.equal((await post()).status, 507, 'the folder cap still holds');
});

test('quote per IP: oltre 50.000 indirizzi la tabella si svuota invece di crescere', () => {
  const ip = nextIp();
  for (let i = 0; i < 3; i++) assert.equal(checkTraceRateLimit(ip, 1).allowed, true);
  assert.equal(checkTraceRateLimit(ip, 1).allowed, false);
  for (let i = 0; i <= 50_000; i++) checkTraceRateLimit(`k${i}`, 1);
  assert.equal(checkTraceRateLimit(ip, 1).allowed, true);
});
