// Sandbox, profili e processo server del banco di parità.
//
// Ogni (profilo, implementazione) ha una cartella sua sotto $TMPDIR:
//   <root>/<profilo>/<node|rust>/{home/, data/{sessions.jsonl, events-v2.jsonl, diagnostics/}}
// `data/` NON esiste all'avvio (come in un primo deploy): lo crea il server alla
// prima scrittura. Il processo gira con un ambiente minimo.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { freePort, waitForPort } from './client.mjs';
import { decodeBuf, normalizeLogLines } from './normalize.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SPEC_DIR = path.resolve(HERE, '../../../../calib-telemetry'); // specifica JS (sola lettura)
export const REPO_ROOT = path.resolve(HERE, '../../../../..');
export const DAY_MS = 86_400_000;
export const FILE_RE = /^SC-[A-Z2-7]{8}\.json$/;

export const midnightMs = (now = Date.now()) => Math.floor(now / DAY_MS) * DAY_MS;
export const todayUtc = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Profili
// ---------------------------------------------------------------------------

const QUOTA_ENV = {
  NODE_ENV: 'test',
  DIAG_DAILY_MAX_REPORTS: '3',
  DIAG_DAILY_MAX_BYTES: '2400',
  DIAG_MAX_FILES: '5',
  DIAG_IP_DAY_MAX: '2',
  DIAG_DIR_LIMIT: String(1024 * 1024),
};

/** Cartella report vuota e `data/` prima dell'avvio: il profilo `seeded` pre-popola. */
export const PROFILES = {
  prod: { desc: 'default con percorsi della sandbox, NODE_ENV=production', env: { NODE_ENV: 'production' } },
  test: { desc: 'NODE_ENV=test (monta POST /__test/throw-500)', env: { NODE_ENV: 'test' } },
  quota: { desc: 'quote diagnostiche piccole (come calib-diagnostics-quota.test.js)', env: QUOTA_ENV },
  diagwide: {
    desc: 'come prod ma senza quote giornaliere/per IP (molti report validi in fila)',
    env: { NODE_ENV: 'production', DIAG_DAILY_MAX_REPORTS: '100000', DIAG_DAILY_MAX_BYTES: '10000000000', DIAG_IP_DAY_MAX: '1000000' },
  },
  defaultdiag: { desc: 'senza DIAG_DIR: diagnostics/ accanto a DATA_V2_PATH', env: { NODE_ENV: 'production' }, diagDir: false },
  xff: { desc: 'X-Forwarded-For / chiave del rate limit (riavvii frequenti)', env: { NODE_ENV: 'production' } },
  fresh: { desc: 'data/ inesistente all\'avvio: modi delle cartelle create dal server', env: { NODE_ENV: 'production' } },
  fserr: { desc: 'errori del filesystem (cartella dati file/directory/sola lettura)', env: { NODE_ENV: 'production' } },
  seeded: {
    desc: 'diagnostics/ pre-popolata e 0755 all\'avvio: pulizia a 180 giorni, file estranei, nomi finti',
    env: { NODE_ENV: 'production' },
    seed: (sb) => {
      sb.mkdir('diag', 0o755);
      sb.chmod('diag', 0o755);
      sb.seedReport('SC-AAAAAAAA.json', { daysAgo: 181, bytes: 700 }); // da cancellare
      sb.seedReport('SC-AAAAAAAB.json', { daysAgo: 180, bytes: 700 }); // al limite: resta (mtime = mezzanotte di 180 giorni fa)
      sb.seedReport('SC-AAAAAAAC.json', { daysAgo: 179, bytes: 700 });
      sb.seedReport('SC-AAAAAAAD.json', { daysAgo: 400, bytes: 10, mode: 0o644 }); // da cancellare, anche se 644
      sb.seedReport('SC-AAAAAAAE.json', { daysAgo: 0, bytes: 900, mode: 0o640 });
      sb.seedReport('notes.txt', { daysAgo: 500, bytes: 20 }); // estraneo: resta
      sb.seedReport('SC-aaaaaaaa.json', { daysAgo: 500, bytes: 20 }); // minuscole: estraneo
      sb.seedReport('SC-AAAAAAA.json', { daysAgo: 500, bytes: 20 }); // 7 caratteri: estraneo
      sb.seedReport('SC-AAAAAAAAA.json', { daysAgo: 500, bytes: 20 }); // 9 caratteri: estraneo
      sb.seedReport('SC-AAAAAAAA.json.bak', { daysAgo: 500, bytes: 20 }); // estensione extra: estraneo
      sb.seedReport('SC-AAAAAAA1.json', { daysAgo: 500, bytes: 20 }); // '1' non e' base32: estraneo
      sb.seedReport('.SC-AAAAAAAF.json', { daysAgo: 500, bytes: 20 }); // nascosto: estraneo
      sb.mkdir('diag/sub', 0o755);
      sb.seedReport('sub/SC-AAAAAAAG.json', { daysAgo: 500, bytes: 20 }); // sottocartella: non si scende
      sb.symlink('SC-AAAAAAAE.json', 'diag/SC-AAAAAAAH.json'); // symlink a un file di oggi: statSync lo segue
      sb.symlink('manca.json', 'diag/SC-AAAAAAAJ.json'); // symlink rotto: ENOENT ignorato
      sb.seedReport('SC-AAAAAAAK.json', { ageMs: 180 * DAY_MS - 90_000, bytes: 40 }); // 90 s prima dei 180 giorni: resta
      sb.seedReport('SC-AAAAAAAL.json', { ageMs: 180 * DAY_MS + 90_000, bytes: 40 }); // 90 s dopo: si cancella
    },
  },
  seededdir: {
    desc: 'diagnostics/ con una DIRECTORY vecchia chiamata come un report (unlink fallisce: la scansione si ferma)',
    env: { NODE_ENV: 'production' },
    seed: (sb) => {
      sb.mkdir('diag', 0o700);
      sb.seedReport('SC-AAAAAAAA.json', { daysAgo: 400, bytes: 300 });
      sb.mkdir('diag/SC-BBBBBBBB.json', 0o755);
      sb.utimes('diag/SC-BBBBBBBB.json', -400);
      sb.seedReport('SC-CCCCCCCC.json', { daysAgo: 2, bytes: 300 });
    },
  },
  traces: {
    desc: 'tracce grezze con le quote vere; corpo in 700 ms',
    env: { NODE_ENV: 'production', TRACES_BODY_TIMEOUT_MS: '700' },
  },
  tracesquota: {
    desc: 'quote piccole per le tracce, TRACES_DIR esplicita',
    env: {
      NODE_ENV: 'production', TRACES_IP_MINUTE_MAX: '3', TRACES_IP_DAY_MAX: '0x3', TRACES_IP_DAY_MAX_BYTES: '1.5e6',
      TRACES_DIR_LIMIT: '3000000', TRACES_DAILY_MAX_BYTES: '2000000', TRACES_MAX_READING: '2', TRACES_BODY_TIMEOUT_MS: '700',
    },
    tracesDir: 'tr',
  },
  envnum: {
    desc: 'variabili numeriche scritte in modo esotico (Number() di JS: spazi, 0x, notazione scientifica)',
    env: { NODE_ENV: 'production', DIAG_DAILY_MAX_REPORTS: ' 4 ', DIAG_IP_DAY_MAX: '0x2', DIAG_MAX_FILES: '1e1', DIAG_DAILY_MAX_BYTES: '1e6', DIAG_DIR_LIMIT: '1048576.9' },
  },
  envbad: {
    desc: 'variabili numeriche non valide o zero: ricadono sul default (NaN || default)',
    env: { NODE_ENV: 'production', DIAG_DAILY_MAX_REPORTS: 'abc', DIAG_IP_DAY_MAX: '0', DIAG_MAX_FILES: '', DIAG_DAILY_MAX_BYTES: '-', DIAG_DIR_LIMIT: 'Infinity' },
  },
};

// ---------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------

export class Sandbox {
  constructor(root, profileName, label) {
    this.root = path.join(root, profileName, label);
    this.home = path.join(this.root, 'home');
    this.data = path.join(this.root, 'data');
    this.sessions = path.join(this.data, 'sessions.jsonl');
    this.events = path.join(this.data, 'events-v2.jsonl');
    this.diagDir = path.join(this.data, 'diagnostics');
    this.tracesDir = path.join(this.data, PROFILES[profileName].tracesDir ?? 'traces');
    this.seeded = new Set(); // nomi dei report creati dal banco: restano letterali nelle viste
    fs.mkdirSync(this.home, { recursive: true });
  }

  /** Percorso assoluto: "diag", "data", "sessions", "events" oppure un percorso relativo a data/. */
  p(rel) {
    if (rel === 'data') return this.data;
    if (rel === 'sessions') return this.sessions;
    if (rel === 'events') return this.events;
    if (rel === 'diag') return this.diagDir;
    if (rel.startsWith('diag/')) return path.join(this.diagDir, rel.slice(5));
    return path.join(this.data, rel);
  }

  mkdir(rel, mode = 0o700) {
    fs.mkdirSync(this.p(rel), { recursive: true, mode });
  }

  chmod(rel, mode) {
    fs.chmodSync(this.p(rel), mode);
  }

  rm(rel) {
    fs.rmSync(this.p(rel), { recursive: true, force: true });
  }

  exists(rel) {
    return fs.existsSync(this.p(rel));
  }

  write(rel, content, { mode } = {}) {
    fs.mkdirSync(path.dirname(this.p(rel)), { recursive: true });
    fs.writeFileSync(this.p(rel), content, mode === undefined ? undefined : { mode });
    if (mode !== undefined) fs.chmodSync(this.p(rel), mode);
  }

  truncate(rel, size) {
    fs.mkdirSync(path.dirname(this.p(rel)), { recursive: true });
    if (!fs.existsSync(this.p(rel))) fs.writeFileSync(this.p(rel), '');
    fs.truncateSync(this.p(rel), size);
  }

  symlink(target, rel) {
    fs.symlinkSync(target, this.p(rel));
  }

  /** mtime/atime = mezzanotte UTC di oggi + `days` giorni (negativo = passato). */
  utimes(rel, days) {
    const t = (midnightMs() + days * DAY_MS) / 1000;
    fs.utimesSync(this.p(rel), t, t);
  }

  /** Un report già salvato `daysAgo` giorni fa (mtime = mezzanotte UTC, come li scrive il server). */
  seedReport(name, { daysAgo = 0, ageMs, bytes = 600, content, mode = 0o600 } = {}) {
    fs.mkdirSync(this.diagDir, { recursive: true, mode: 0o700 });
    const rel = `diag/${name}`;
    fs.writeFileSync(this.p(rel), content ?? 'x'.repeat(bytes), { mode });
    fs.chmodSync(this.p(rel), mode);
    if (ageMs !== undefined) {
      const t = (Date.now() - ageMs) / 1000;
      fs.utimesSync(this.p(rel), t, t);
    } else {
      this.utimes(rel, -daysAgo);
    }
    this.seeded.add(name);
  }
}

// ---------------------------------------------------------------------------
// Processo server
// ---------------------------------------------------------------------------

const LIVE = new Set();
export function killAll() {
  for (const s of LIVE) s.kill();
}

export class ServerProc {
  /** kind: 'node' | 'rust'. */
  constructor({ label, kind, rustBin, sandbox, profile }) {
    this.label = label;
    this.kind = kind;
    this.rustBin = rustBin;
    this.sb = sandbox;
    this.profile = profile;
    this.out = '';
    this.err = '';
    this.proc = null;
    this.port = null;
    this.exit = null;
    this.starts = 0;
  }

  env(port) {
    const e = {
      PATH: process.env.PATH,
      HOME: this.sb.home,
      TZ: 'UTC',
      PORT: String(port),
      DATA_PATH: this.sb.sessions,
      DATA_V2_PATH: this.sb.events,
    };
    if (this.profile.diagDir !== false) e.DIAG_DIR = this.sb.diagDir;
    if (this.profile.tracesDir) e.TRACES_DIR = this.sb.tracesDir; // senza: accanto a DATA_V2_PATH
    return { ...e, ...this.profile.env };
  }

  async start() {
    this.port = await freePort();
    this.exit = null;
    const env = this.env(this.port);
    const cmd = this.kind === 'rust' ? this.rustBin : process.execPath;
    const args = this.kind === 'rust' ? [] : [path.join(SPEC_DIR, 'server.js')];
    const cwd = this.kind === 'rust' ? this.sb.root : SPEC_DIR;
    const proc = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    this.starts += 1;
    proc.stdout.on('data', (d) => { this.out += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { this.err += d.toString('utf8'); });
    proc.on('exit', (code, signal) => { this.exit = { code, signal }; LIVE.delete(this); });
    proc.on('error', (e) => { this.exit = { code: null, signal: null, error: e.message }; });
    LIVE.add(this);
    const ok = await waitForPort(this.port, { isAlive: () => !this.exit });
    if (ok) {
      // la porta risponde: aspetta anche /api/calib/health (Rust potrebbe aprire la porta prima di essere pronto)
      const { request } = await import('./client.mjs');
      for (let i = 0; i < 100; i++) {
        const r = await request(this.port, { method: 'GET', target: '/api/calib/health' });
        if (r.status === 200) return;
        await new Promise((res) => setTimeout(res, 40));
      }
    }
    const tail = `${this.out}\n${this.err}`.split('\n').slice(-8).join('\n');
    this.kill();
    throw new Error(`il server ${this.label} non e' partito (exit=${JSON.stringify(this.exit)}):\n${tail}`);
  }

  get exited() {
    return !!this.exit;
  }

  kill() {
    if (this.proc && !this.exit) {
      try { this.proc.kill('SIGKILL'); } catch { /* gia' morto */ }
    }
    LIVE.delete(this);
  }

  /** SIGTERM, poi SIGKILL dopo 3 s. Ritorna { code, signal, ms }. */
  async stop() {
    if (!this.proc || this.exit) return this.exit;
    const t0 = Date.now();
    const done = new Promise((res) => this.proc.once('exit', res));
    this.proc.kill('SIGTERM');
    const timer = setTimeout(() => { try { this.proc.kill('SIGKILL'); } catch { /* gia' morto */ } }, 3000);
    await done;
    clearTimeout(timer);
    return { ...this.exit, ms: Date.now() - t0 };
  }

  mark() {
    return { out: this.out.length, err: this.err.length };
  }

  /** Righe normalizzate emesse dopo `mark`. */
  logSince(mark, replacements) {
    return {
      stdout: normalizeLogLines(this.out.slice(mark.out), replacements),
      stderr: normalizeLogLines(this.err.slice(mark.err), replacements),
    };
  }
}

// ---------------------------------------------------------------------------
// Stato su disco
// ---------------------------------------------------------------------------

const sha = (b) => createHash('sha256').update(b).digest('hex');
const MAX_TEXT = 8 * 1024 * 1024;

/** mtime/atime come offset dalla mezzanotte UTC di oggi: "0d" = mezzanotte di oggi. */
export function dayOffset(ms, today = midnightMs()) {
  const d = ms - today;
  const days = Math.floor(d / DAY_MS);
  const rem = d - days * DAY_MS;
  return rem === 0 ? `${days}d` : `~${(d / DAY_MS).toFixed(2)}d`; // non allineato: arrotondato (i seed a tempo variano di ms)
}

function checkReceivedAt(ts, ctx) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(ts)) return `formato:${ts}`;
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) return `non-data:${ts}`;
  if (ts.slice(0, 10) !== ctx.today) return `giorno:${ts.slice(0, 10)}`;
  if (ms < ctx.caseStart - 5000 || ms > Date.now() + 5000) return `fuori-finestra:${ts}`;
  return 'ok';
}

/** Normalizza una riga di sessions/events/report; `checks` raccoglie l'esito delle verifiche sulle date. */
function normalizeText(text, ctx, checks) {
  return text
    .replace(/"receivedAt":"([^"]*)"/g, (m, ts) => { checks.add(`receivedAt ${checkReceivedAt(ts, ctx)}`); return '"receivedAt":"<ts>"'; })
    .replace(/"receivedDay":"([^"]*)"/g, (m, d) => { checks.add(`receivedDay ${d === ctx.today ? 'ok' : `diverso:${d}`}`); return '"receivedDay":"<today>"'; });
}

function viewOfFile(file, ctx, { content = true, times = false } = {}) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    return e.code === 'ENOENT' ? null : { error: e.code };
  }
  const v = { type: st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'symlink' : 'file', mode: (st.mode & 0o777).toString(8), size: st.size };
  if (st.isSymbolicLink()) { v.target = fs.readlinkSync(file); return v; }
  if (!st.isFile()) return v;
  if (times) {
    v.mtime = dayOffset(st.mtimeMs, ctx.midnight);
    v.atime = dayOffset(st.atimeMs, ctx.midnight);
  }
  if (!content) return v;
  const checks = new Set();
  if (st.size <= MAX_TEXT) {
    const text = normalizeText(decodeBuf(fs.readFileSync(file)), ctx, checks);
    if (text.length <= 4096) v.content = text;
    else { v.contentLen = text.length; v.sha256 = sha(text); v.head = text.slice(0, 120); }
  } else {
    const fd = fs.openSync(file, 'r');
    const len = Math.min(st.size, 600);
    const tail = Buffer.alloc(len);
    fs.readSync(fd, tail, 0, len, st.size - len);
    fs.closeSync(fd);
    v.tail = normalizeText(decodeBuf(tail), ctx, checks);
  }
  if (checks.size) v.checks = [...checks].sort();
  return v;
}

/** Foto delle sole stat dei file di diagnostics (senza leggerli: non si toccano gli atime). */
export function statDiag(sb) {
  const out = new Map();
  let names;
  try { names = fs.readdirSync(sb.diagDir); } catch { return out; }
  for (const n of names) {
    try {
      const st = fs.lstatSync(path.join(sb.diagDir, n));
      out.set(n, `${st.ino}:${st.size}:${st.mtimeMs}`);
    } catch { /* sparito */ }
  }
  return out;
}

/** I file delle tracce: nome (oggi e i giorni prima in forma relativa), modo, dimensione e impronta. */
function tracesView(sb, ctx) {
  let names;
  try { names = fs.readdirSync(sb.tracesDir).sort(); } catch { return null; }
  const rel = (n) => {
    const ms = /^\d{4}-\d\d-\d\d\.sctp$/.test(n) ? Date.parse(n.slice(0, 10)) : NaN;
    return Number.isNaN(ms) ? n : `<oggi${(ms - ctx.midnight) / DAY_MS || ''}>.sctp`;
  };
  return {
    mode: (fs.statSync(sb.tracesDir).mode & 0o777).toString(8),
    files: names.map((n) => {
      const f = path.join(sb.tracesDir, n);
      const st = fs.lstatSync(f);
      return [rel(n), (st.mode & 0o777).toString(8), st.size, st.isFile() && st.size < 50_000_000 ? sha(fs.readFileSync(f)) : null];
    }),
  };
}

/** Stato su disco di un caso: i JSONL interi, la cartella dati, e la differenza di diagnostics/ rispetto all'inizio del caso. */
export function diskView(sb, before, ctx) {
  const dirView = (p) => {
    try { const st = fs.statSync(p); return { mode: (st.mode & 0o777).toString(8), type: st.isDirectory() ? 'dir' : 'file' }; } catch { return null; }
  };
  const v = {
    dataDir: dirView(sb.data),
    dataEntries: (() => { try { return fs.readdirSync(sb.data).sort(); } catch { return null; } })(),
    sessions: viewOfFile(sb.sessions, ctx),
    events: viewOfFile(sb.events, ctx),
    diagDir: dirView(sb.diagDir),
    traces: tracesView(sb, ctx),
  };
  const now = statDiag(sb);
  const mapName = (n) => (sb.seeded.has(n) ? n : ctx.codes.has(n.replace(/\.json$/, '')) ? `${ctx.codes.get(n.replace(/\.json$/, ''))}.json` : FILE_RE.test(n) && !before.has(n) ? '<codice-sconosciuto>.json' : n);
  const added = [];
  const changed = [];
  for (const [n, sig] of [...now].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (before.get(n) === sig) continue;
    const info = viewOfFile(path.join(sb.diagDir, n), ctx, { times: true });
    const entry = { name: mapName(n), ...info };
    (before.has(n) ? changed : added).push(entry);
  }
  const removed = [...before.keys()].filter((n) => !now.has(n)).sort().map(mapName);
  // ordine stabile per nome normalizzato (i codici casuali ordinano diversamente fra A e B)
  added.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  v.diag = {
    reports: [...now.keys()].filter((n) => FILE_RE.test(n)).length,
    entries: now.size,
    added: added.length ? added : undefined,
    changed: changed.length ? changed : undefined,
    removed: removed.length ? removed : undefined,
  };
  return v;
}

/** Contenuto testuale di tutti i file dentro diagnostics/ (per i controlli di privacy). */
export function readAllDiag(sb) {
  const out = [];
  try {
    for (const n of fs.readdirSync(sb.diagDir)) {
      const f = path.join(sb.diagDir, n);
      const st = fs.statSync(f);
      if (st.isFile()) {
        out.push(fs.readFileSync(f, 'latin1'));
        fs.utimesSync(f, st.atime, st.mtime); // leggere aggiorna l'atime: lo si rimette com'era (l'atime dei report e' sotto esame)
      }
    }
  } catch { /* nessuna cartella */ }
  return out;
}
