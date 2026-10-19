// Contesto di un caso: registra una sequenza di "passi" (richieste e
// osservazioni) che poi vengono confrontati fra riferimento (A) e candidato (B).

import { request, exchange } from './client.mjs';
import { viewOf, mapCodes } from './normalize.mjs';
import { statDiag, readAllDiag, midnightMs, todayUtc } from './sandbox.mjs';
import { deviazione } from './deviazioni.mjs';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const toPairs = (h) => (Array.isArray(h) ? h.map((p) => [...p]) : Object.entries(h ?? {}).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]])));

export class CaseCtx {
  constructor({ sess, def, server, sb }) {
    this.sess = sess;
    this.def = def;
    this.server = server;
    this.sb = sb;
    this.steps = [];
    this.before = new Map();
    this.caseStart = Date.now();
    this.today = todayUtc();
    this.midnight = midnightMs();
  }

  get port() {
    return this.server.port;
  }

  get codes() {
    return this.sess.codes;
  }

  /** IP sintetico nuovo (X-Forwarded-For): ogni richiesta ha il suo bucket, salvo ip esplicito. */
  freshIp() {
    const n = ++this.sess.ipCounter;
    return `10.${100 + ((n >> 16) & 0x3f)}.${(n >> 8) & 0xff}.${n & 0xff}`;
  }

  /** Costruisce lo spec finale: X-Forwarded-For (ip: null = nessuno; xff: array = header ripetuti). */
  prepare(spec) {
    const s = { ...spec };
    const headers = toPairs(s.headers);
    const has = headers.some(([k]) => k.toLowerCase() === 'x-forwarded-for');
    if (!has && s.ip !== null) {
      if (s.xff) for (const v of s.xff) headers.push(['X-Forwarded-For', v]);
      else headers.push(['X-Forwarded-For', s.ip ?? this.freshIp()]);
    }
    if (s.origin !== undefined) headers.push(['Origin', s.origin]);
    s.headers = headers;
    return s;
  }

  /** Esegue una richiesta e registra il passo. `opts`: norm, mapBody, dropHeaders, showClosed, statusText, hardMs, halfCloseMs. */
  async req(label, spec, opts = {}) {
    const dev = this.sess.deviazioni ? deviazione(this.def.id, label) : null;
    if (dev) {
      // Passo non eseguito (vedi lib/deviazioni.mjs): uguale su A e B.
      this.sess.saltati.push(`${this.def.id} :: ${label}`);
      const view = { note: { deviazioneNota: dev.motivo } };
      this.steps.push({ label, view });
      return Object.assign(this.wrap({ status: 0, headers: [], body: Buffer.alloc(0) }), { view });
    }
    const s = this.prepare(spec);
    const resp = await request(this.port, s, { halfCloseMs: opts.halfCloseMs ?? null, hardMs: opts.hardMs ?? 8000 });
    resp.target = typeof s.target === 'string' ? s.target : '';
    const view = viewOf(resp, opts, this.sess);
    this.steps.push({ label, view });
    return Object.assign(this.wrap(resp), { view });
  }

  /** Una richiesta NON registrata come passo: ritorna la vista (per riassumere raffiche). */
  async probe(spec, opts = {}) {
    const resp = await request(this.port, this.prepare(spec), {});
    return viewOf(resp, opts, this.sess);
  }

  /** Più richieste sulla stessa connessione (keep-alive o pipelining). */
  async seq(label, specs, opts = {}) {
    const list = specs.map((s) => this.prepare({ keepAlive: true, ...s }));
    list[list.length - 1].keepAlive = false;
    const r = await exchange(this.port, list, { pipeline: !!opts.pipeline, hardMs: opts.hardMs ?? 8000 });
    list.forEach((s, i) => { if (r.responses[i]) r.responses[i].target = typeof s.target === 'string' ? s.target : ''; });
    const views = list.map((_, i) => (r.responses[i] ? viewOf(r.responses[i], { ...opts, showClosed: false }, this.sess) : { noResponse: 'nessuna risposta' }));
    this.steps.push({ label, view: { note: { responses: views.map((v) => ({ status: v.status, headers: v.headers, body: v.body, noResponse: v.noResponse })), closedByServer: r.closedByServer, trailingBytes: r.trailing } } });
    return r;
  }

  wrap(resp) {
    const get = (n) => resp.headers?.find(([k]) => k.toLowerCase() === n)?.[1];
    return {
      status: resp.status,
      get,
      text: () => (resp.body ? resp.body.toString('utf8') : ''),
      json: () => { try { return JSON.parse(resp.body.toString('utf8')); } catch { return null; } },
      raw: resp,
    };
  }

  /** POST di un corpo (stringa/Buffer/oggetto) con Content-Type JSON di default. */
  post(label, target, body, { headers = [], ip, xff, ...opts } = {}) {
    const h = toPairs(headers);
    if (!h.some(([k]) => k.toLowerCase() === 'content-type')) h.unshift(['Content-Type', 'application/json']);
    const payload = body !== null && typeof body === 'object' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body;
    return this.req(label, { method: 'POST', target, headers: h, body: payload, ip, xff }, opts);
  }

  get(label, target, spec = {}, opts = {}) {
    return this.req(label, { method: 'GET', target, ...spec }, opts);
  }

  /** N richieste con lo stesso spec e lo stesso IP; UN passo con status e RateLimit (t escluso). */
  async burst(label, n, spec, opts = {}) {
    const ip = spec.ip === undefined ? this.freshIp() : spec.ip;
    const rows = [];
    for (let i = 0; i < n; i++) {
      const s = this.prepare({ ...spec, ip });
      const resp = await request(this.port, s, {});
      const rl = resp.headers?.find(([k]) => k.toLowerCase() === 'ratelimit')?.[1] ?? '-';
      rows.push(`${resp.status ?? resp.noResponse} ${rl.replace(/;t=\d+/, ';t=#')}`);
    }
    this.steps.push({ label, view: { note: rows } });
    return ip;
  }

  /** n richieste contemporanee: UN passo con le coppie "status RateLimit" ordinate (l'ordine di arrivo non conta). */
  async parallel(label, n, makeSpec) {
    const specs = Array.from({ length: n }, (_, i) => this.prepare(makeSpec(i)));
    const resps = await Promise.all(specs.map((s) => request(this.port, s, {})));
    const rows = resps.map((r) => `${r.status ?? r.noResponse} ${(r.headers?.find(([k]) => k.toLowerCase() === 'ratelimit')?.[1] ?? '-').replace(/;t=\d+/, ';t=#')}`).sort();
    this.steps.push({ label, view: { note: rows } });
  }

  note(label, value) {
    this.steps.push({ label, view: { note: value } });
  }

  /** Riavvio del server (stessa sandbox): la scansione all'avvio gira di nuovo. `reset` svuota diagnostics/; `seed` prepara file prima dell'avvio. */
  async reboot({ reset = false, seed = null, label = 'riavvio' } = {}) {
    await sleep(30);
    await this.server.stop();
    if (reset) {
      this.sb.rm('diag');
    }
    this.before = statDiag(this.sb);
    if (seed) seed(this.sb);
    await this.server.start();
    this.steps.push({ label, view: { note: 'riavviato' } });
  }

  /** I file in diagnostics/ contengono uno qualsiasi degli aghi? (privacy) */
  diagContains(needles) {
    const files = readAllDiag(this.sb);
    return needles.map((n) => `${n}: ${files.some((f) => f.includes(n))}`);
  }
}

export { mapCodes };
