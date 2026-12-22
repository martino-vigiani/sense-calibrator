#!/usr/bin/env node
// Misure Node vs Rust su calib-telemetry: RSS a riposo, CPU a riposo, CPU e
// latenza per richiesta, RSS dopo il carico. Solo moduli built-in di Node 22.
// Dati in una cartella temporanea (o in --data <dir>, che viene COPIATA).
//
//   node tools/misura.mjs --rust target/release/calib-telemetry-rs [--node ../calib-telemetry/server.js]
//        [--port 3097] [--n 2000] [--idle 30] [--data /percorso/dati-da-copiare] [--solo rust|node]
//
// Su Linux la CPU si legge da /proc/<pid>/stat, su macOS da `ps -o cputime`.

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = { rust: null, node: path.join(HERE, '..', '..', 'calib-telemetry', 'server.js'), port: 3097, n: 2000, idle: 30, data: null, solo: null };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  const v = () => process.argv[++i];
  if (a === '--rust') args.rust = v();
  else if (a === '--node') args.node = v();
  else if (a === '--port') args.port = Number(v());
  else if (a === '--n') args.n = Number(v());
  else if (a === '--idle') args.idle = Number(v());
  else if (a === '--data') args.data = v();
  else if (a === '--solo') args.solo = v();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CONTRACT = path.join(path.dirname(args.node), 'contract');
const EV = JSON.parse(fs.readFileSync(path.join(CONTRACT, 'events-v2.fixtures.json'), 'utf8')).valid.map((f) => JSON.stringify(f.event));
const DG = JSON.parse(fs.readFileSync(path.join(CONTRACT, 'diagnostics-v1.fixtures.json'), 'utf8')).valid.map((f) => JSON.stringify(f.report));
const V1 = JSON.stringify({ t: '2026-07-20T10:00:00.000Z', board: 'BDM-030', fw: 16777258, before: { off: [4.2, 1.5], noise: [0.5, 0.6] }, after: { off: [0.55, 0.55], noise: [0.4, 0.4] }, passes: [1.24, 0.55], unstableEvents: 0, gate: 0.95, gateOff: false });

const TICK = 100; // USER_HZ su Linux
function cpuMs(pid) {
  if (os.platform() === 'linux') {
    const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
    return ((Number(f[11]) + Number(f[12])) * 1000) / TICK;
  }
  const t = execFileSync('ps', ['-o', 'cputime=', '-p', String(pid)]).toString().trim(); // m:ss.cc
  const [m, s] = t.split(':');
  return (Number(m) * 60 + Number(s)) * 1000;
}
function rssKiB(pid) {
  if (os.platform() === 'linux') {
    const m = /VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
    return Number(m[1]);
  }
  return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim());
}

const agent = new http.Agent({ keepAlive: false });
function req(method, p, body, ip) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const r = http.request({ host: '127.0.0.1', port: args.port, method, path: p, agent, headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-forwarded-for': ip } : { 'x-forwarded-for': ip } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, ms: Number(process.hrtime.bigint() - t0) / 1e6 }));
    });
    r.on('error', () => resolve({ status: 0, ms: 0 }));
    if (body) r.write(body);
    r.end();
  });
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

const pct = (a, p) => a[Math.min(a.length - 1, Math.floor((a.length * p) / 100))];

async function measure(kind) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `calib-rs-misura-${kind}-`));
  const data = path.join(dir, 'data');
  if (args.data) copyDir(args.data, data);
  else fs.mkdirSync(data);
  const env = {
    PATH: process.env.PATH, HOME: dir, PORT: String(args.port), HOST: '127.0.0.1', NODE_ENV: 'production',
    DATA_PATH: path.join(data, 'sessions.jsonl'), DATA_V2_PATH: path.join(data, 'events-v2.jsonl'), DIAG_DIR: path.join(data, 'diagnostics'),
    DIAG_DAILY_MAX_REPORTS: '1000000', DIAG_DAILY_MAX_BYTES: '1000000000', DIAG_IP_DAY_MAX: '1000000',
  };
  const t0 = Date.now();
  const proc = kind === 'rust'
    ? spawn(args.rust, [], { env, stdio: 'ignore' })
    : spawn(process.execPath, [args.node], { env, cwd: path.dirname(args.node), stdio: 'ignore' });
  let up = false;
  for (let i = 0; i < 400 && !up; i++) {
    up = (await req('GET', '/api/calib/health', null, '10.0.0.1')).status === 200;
    if (!up) await sleep(10);
  }
  const startMs = Date.now() - t0;
  await sleep(1500);
  const out = { kind, startMs, rssIdleKiB: rssKiB(proc.pid) };
  const c0 = cpuMs(proc.pid);
  await sleep(args.idle * 1000);
  out.cpuIdleMsPerMin = ((cpuMs(proc.pid) - c0) / args.idle) * 60;

  // Carico: v2 (la maggioranza del traffico reale), v1, diagnostica, health.
  const lat = { v2: [], v1: [], diag: [], health: [] };
  const mix = [];
  for (let i = 0; i < args.n; i++) mix.push(['v2', 'POST', '/api/calib/v2/events', EV[i % EV.length]]);
  for (let i = 0; i < args.n / 4; i++) mix.push(['v1', 'POST', '/api/calib/v1/sessions', V1]);
  for (let i = 0; i < args.n / 20; i++) mix.push(['diag', 'POST', '/api/calib/v2/diagnostics', DG[i % DG.length]]);
  for (let i = 0; i < args.n / 20; i++) mix.push(['health', 'GET', '/health', null]);
  const c1 = cpuMs(proc.pid);
  const w0 = Date.now();
  let bad = 0;
  for (let i = 0; i < mix.length; i++) {
    const [k, m, p, b] = mix[i];
    const r = await req(m, p, b, `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
    if (!(r.status >= 200 && r.status < 300)) bad++;
    lat[k].push(r.ms);
  }
  out.wallMs = Date.now() - w0;
  out.requests = mix.length;
  out.non2xx = bad;
  out.cpuLoadMs = cpuMs(proc.pid) - c1;
  out.cpuUsPerReq = (out.cpuLoadMs * 1000) / mix.length;
  out.rssAfterKiB = rssKiB(proc.pid);
  for (const [k, a] of Object.entries(lat)) {
    a.sort((x, y) => x - y);
    out[`p50_${k}`] = Number(pct(a, 50).toFixed(3));
    out[`p99_${k}`] = Number(pct(a, 99).toFixed(3));
  }
  await sleep(1000);
  out.rssAfterIdleKiB = rssKiB(proc.pid);
  proc.kill('SIGTERM');
  await new Promise((r) => proc.on('exit', r));
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

const res = [];
if (args.solo !== 'rust') res.push(await measure('node'));
if (args.rust && args.solo !== 'node') res.push(await measure('rust'));
console.log(JSON.stringify(res, null, 2));
if (res.length === 2) {
  const [n, r] = res;
  const d = (a, b) => `${(((b - a) / a) * 100).toFixed(0)}%`;
  console.log(`RSS a riposo: ${(n.rssIdleKiB / 1024).toFixed(1)} → ${(r.rssIdleKiB / 1024).toFixed(1)} MiB (${d(n.rssIdleKiB, r.rssIdleKiB)})`);
  console.log(`RSS dopo il carico: ${(n.rssAfterKiB / 1024).toFixed(1)} → ${(r.rssAfterKiB / 1024).toFixed(1)} MiB (${d(n.rssAfterKiB, r.rssAfterKiB)})`);
  console.log(`CPU per richiesta: ${n.cpuUsPerReq.toFixed(0)} → ${r.cpuUsPerReq.toFixed(0)} µs (${d(n.cpuUsPerReq, r.cpuUsPerReq)})`);
  console.log(`CPU a riposo: ${n.cpuIdleMsPerMin.toFixed(1)} → ${r.cpuIdleMsPerMin.toFixed(1)} ms/min`);
  console.log(`avvio: ${n.startMs} → ${r.startMs} ms`);
}
