'use strict';

// La coda delle tracce chiuse: le codifica e le spedisce, una parte alla volta
// e in ordine (docs/raw-traces.md, sezione 8). Puro: consenso, `busy`, orologio
// e rete sono passati da chi chiama. Tutto resta in memoria.

import { EVENTS_V2_ENDPOINT } from '../telemetry-v2.js';
import { encodePart, planTrace } from './encode.js';

export const TRACES_ENDPOINT = EVENTS_V2_ENDPOINT.replace(/\/events$/, '/traces');

// Una parte al servizio. Un Uint8Array e non uno stream, così la richiesta
// porta la sua lunghezza.
export const postTracePart = (body, signal) => fetch(TRACES_ENDPOINT, {
  method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body, credentials: 'omit', signal,
});

export const UPLOAD_DEFAULTS = Object.freeze({
  visitBytes: 10_000_000,
  timeoutMs: 60_000,
  retryMs: 30_000,
  // Una fetta di codifica dura al più questo, poi cede il passo.
  sliceMs: 3,
  busyPollMs: 250,
});

// deps:
//   consent()   'on' | 'waiting' | altro: riletto prima di ogni passo. 'waiting'
//               trattiene; un altro valore, o un errore, è una revoca
//   busy()      vero mentre una calibrazione è in corso
//   context()   { scope, sid, app, skipped } per l'intestazione
//   send(body, signal) → Promise<{ status }>
//   clock       { now, setTimeout, clearTimeout }
//   CompressionStream, AbortController  null se mancano
//   release(trace), skip()  dal registratore
//   onRevoked() la coda ha visto una revoca e si è svuotata
//   onStop()    il servizio ha chiuso il canale per questa visita
export function createTraceQueue({
  consent, busy, context, send, clock, CompressionStream = null, AbortController = null,
  release = () => {}, skip = () => {}, onRevoked = () => {}, onStop = () => {}, params = {},
}) {
  const p = { ...UPLOAD_DEFAULTS, ...params };
  const sleep = ms => new Promise(resolve => clock.setTimeout(resolve, ms));
  const states = []; // per il debug e i test: numeri e stati, mai contenuti
  let queue = [];
  let generation = 0; // una revoca la alza: nulla di prima parte più
  let uploaded = 0;
  let running = false;
  let inFlight = null;
  let stopped = false;

  const cancelled = () => Object.assign(new Error('cancelled'), { cancelled: true });
  function read() {
    try { return consent(); } catch { return 'off'; }
  }
  // Vero solo con il consenso acceso. Spento, anche per un attimo, scarta ciò
  // che c'era: se torna acceso non deve ripartire.
  function allowed() {
    const now = read();
    if (now !== 'on' && now !== 'waiting' && (queue.length || inFlight)) { discard(); onRevoked(); }
    return now === 'on';
  }
  // Il permesso di fare il prossimo passo: aspetta la fine di una calibrazione,
  // poi rilegge tutto.
  async function turn(mine) {
    while (allowed() && mine === generation && busy()) await sleep(p.busyPollMs);
    if (!allowed() || mine !== generation || stopped) throw cancelled();
  }
  function breather(mine) {
    let since = clock.now();
    return async () => {
      if (clock.now() - since < p.sliceMs && !busy()) return;
      await sleep(0);
      await turn(mine);
      since = clock.now();
    };
  }

  // Una richiesta: 'ok', 'retry', 'stop' o 'refused'. Un annullamento lancia.
  async function request(body, mine) {
    await turn(mine);
    const abort = AbortController ? new AbortController() : null;
    const timer = clock.setTimeout(() => abort?.abort(), p.timeoutMs);
    inFlight = abort;
    try {
      const { status } = await send(body, abort?.signal);
      if (status >= 200 && status < 300) return 'ok';
      if ([404, 410, 429, 507].includes(status)) return 'stop';
      return status === 408 || status >= 500 ? 'retry' : 'refused';
    } catch {
      if (mine !== generation) throw cancelled();
      return 'retry';
    } finally {
      if (inFlight === abort) inFlight = null;
      clock.clearTimeout(timer);
    }
  }

  async function sendTrace(trace, state, mine) {
    const plan = planTrace(trace);
    const ctx = context();
    state.parts = plan.parts;
    for (let part = 0; part < plan.parts; part++) {
      await turn(mine);
      state.state = 'encoding';
      const body = await encodePart(trace, plan, part, ctx, { breathe: breather(mine), CompressionStream });
      // Il tetto della visita scarta tracce intere: la prima parte dice quanto
      // peserà il resto.
      if (uploaded + body.length * (part === 0 ? plan.parts : 1) > p.visitBytes) { skip(); return 'dropped'; }
      state.state = 'sending';
      let result = await request(body, mine);
      if (result === 'retry') {
        await sleep(p.retryMs);
        result = await request(body, mine);
      }
      if (result === 'stop') return 'stopped';
      if (result !== 'ok') return 'failed';
      uploaded += body.length;
      state.sent += 1;
      state.bytes += body.length;
    }
    return 'sent';
  }

  async function pump() {
    if (running) return;
    running = true;
    try {
      while (!stopped && allowed() && queue.length) {
        const { trace, state } = queue[0];
        const mine = generation;
        let outcome;
        try { outcome = await sendTrace(trace, state, mine); } catch (error) { outcome = error?.cancelled ? 'discarded' : 'failed'; }
        // Dopo una revoca la coda è già stata svuotata, e può averne di nuove.
        if (queue[0]?.trace === trace) queue.shift();
        if (state.state !== 'discarded') { state.state = outcome; release(trace); }
        if (outcome === 'stopped') stop();
      }
    } finally {
      running = false;
      allowed();
    }
  }

  function discard() {
    generation += 1;
    const dropped = queue;
    queue = [];
    for (const { trace, state } of dropped) { state.state = 'discarded'; release(trace); }
    inFlight?.abort();
    inFlight = null;
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    discard();
    onStop();
  }

  return {
    get full() { return uploaded >= p.visitBytes; },
    get uploaded() { return uploaded; },
    get stopped() { return stopped; },
    states: () => states.map(s => ({ ...s })),
    add(trace) {
      const state = { trace: trace.id, kind: trace.kind, end: trace.end, reports: trace.total, state: 'waiting', parts: 0, sent: 0, bytes: 0 };
      states.push(state);
      if (stopped) { state.state = 'discarded'; release(trace); return; }
      queue.push({ trace, state });
      allowed();
      pump();
    },
    // La scelta sull'avviso è arrivata: ciò che aspettava parte.
    kick() { pump(); },
    discard,
  };
}
