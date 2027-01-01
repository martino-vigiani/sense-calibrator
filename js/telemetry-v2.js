'use strict';

// Telemetria v2: eventi tipizzati per POST /api/calib/v2/events.
//
// Il contratto è uno solo: ops/calib-telemetry/contract/events-v2.schema.json,
// copiato nel servizio (subralabs-v2/code/calib-telemetry/contract/). Qui ne
// arriva la copia JS generata (telemetry-v2-schema.js, test/telemetry-v2.test.js
// la confronta col JSON), e ogni evento passa dallo stesso validatore che usa il
// server PRIMA di lasciare il browser: un bug nei builder produce un evento
// scartato in locale, mai un campo in più in rete.
//
// Il payload v1 (js/telemetry.js) resta com'è, per le pagine già in cache e per
// il confronto dei KPI: le sessioni Quick complete partono su v1 E su v2.
//
// Privacy per costruzione: nessun seriale, chiave del controller, testo libero
// o orario del client. `sid` è casuale per caricamento di pagina e distinto
// dal SESSION_ID degli eventi locali; `seq` ordina gli eventi della visita, `app`
// è la data della release. Il giorno di ricezione lo aggiunge il server.

import { EVENTS_V2_SCHEMA } from './telemetry-v2-schema.js';
import { summarizeLandings } from './calib/landing.js';

export const EVENTS_V2_ENDPOINT = 'https://subralabs.com/api/calib/v2/events';
// Data della release che produce gli eventi (YYYYMMDD). Va aggiornata a ogni
// rilascio che cambia cosa si misura o come si comporta Quick, così il report
// separa le versioni (la release 1016 non l'ha fatto: i suoi dati restano
// mescolati a 20261013). 20261019: Quick a una passata sui controller che
// hanno mostrato la firma X sinistra. 20261219: Guided sotto il 15% propone
// prima Quick, e le viste di esito non mandano più a Guided sotto il 15%.
// 20270102: registrazioni del controller (js/trace/); calibrazioni invariate.
export const TELEMETRY_APP_BUILD = 20270102;
// Versione della descrizione a cui acconsente chi sceglie "Keep sharing".
// Salvata in localStorage (`sense-telemetry-scope`): se la pagina ne mostra una
// più nuova, l'avviso ricompare prima che partano le categorie nuove.
export const TELEMETRY_SCOPE = 6;

/* ------------------------------ validatore ------------------------------ */

// Sottoinsieme di JSON Schema 2020-12 usato dal contratto. Una parola chiave
// non gestita fa lanciare invece di passare in silenzio: se lo schema cresce,
// il validatore deve crescere con lui (stessa regola nel server).
const ANNOTATIONS = new Set(['$schema', '$id', 'title', 'description', 'discriminator', '$defs']);
const KEYWORDS = new Set(['$ref', 'type', 'const', 'enum', 'minimum', 'maximum', 'pattern', 'minItems', 'maxItems',
  'items', 'uniqueItems', 'required', 'properties', 'additionalProperties', 'oneOf']);

const typeOf = value => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isFinite(value) ? (Number.isInteger(value) ? 'integer' : 'number') : 'nonfinite';
  return typeof value;
};
const typeMatches = (value, type) => {
  const actual = typeOf(value);
  return actual === type || (type === 'number' && actual === 'integer');
};

function resolveRef(root, ref) {
  const match = /^#\/\$defs\/([A-Za-z0-9]+)$/.exec(ref);
  const target = match && root.$defs?.[match[1]];
  if (!target) throw new Error(`Unsupported $ref ${ref}`);
  return target;
}

function check(root, schema, value, path, errors) {
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key) && !ANNOTATIONS.has(key)) throw new Error(`Unsupported schema keyword ${key} at ${path}`);
  }
  const fail = message => { errors.push(`${path}: ${message}`); return false; };
  if (schema.$ref && !check(root, resolveRef(root, schema.$ref), value, path, errors)) return false;
  if (schema.oneOf) {
    // Il discriminante sceglie il ramo: messaggi d'errore utili, e con `type`
    // costante in ogni ramo "esattamente uno" equivale a "quello indicato".
    const prop = schema.discriminator?.propertyName;
    if (prop) {
      const target = typeOf(value) === 'object' ? schema.discriminator.mapping?.[value[prop]] : undefined;
      if (typeof target !== 'string' || !Object.prototype.hasOwnProperty.call(schema.discriminator.mapping, value[prop])) {
        return fail(`unknown ${prop}`);
      }
      if (!check(root, { $ref: target }, value, path, errors)) return false;
    } else {
      const matches = schema.oneOf.filter(branch => check(root, branch, value, path, [])).length;
      if (matches !== 1) return fail(`must match exactly one schema (matched ${matches})`);
    }
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(type => typeMatches(value, type))) return fail(`must be ${types.join(' or ')}`);
  }
  if ('const' in schema && value !== schema.const) return fail(`must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some(option => option === value)) return fail('is not an allowed value');
  const kind = typeOf(value);
  if (kind === 'integer' || kind === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return fail(`must be ≥ ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) return fail(`must be ≤ ${schema.maximum}`);
  }
  if (kind === 'string' && schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) {
    return fail('does not match the pattern');
  }
  if (kind === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems) return fail(`needs at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return fail(`allows at most ${schema.maxItems} items`);
    if (schema.uniqueItems && new Set(value.map(item => JSON.stringify(item))).size !== value.length) return fail('has duplicate items');
    if (schema.items) {
      for (let i = 0; i < value.length; i++) if (!check(root, schema.items, value[i], `${path}[${i}]`, errors)) return false;
    }
  }
  if (kind === 'object') {
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) return fail(`missing field ${key}`);
    }
    const props = schema.properties ?? {};
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        if (!check(root, props[key], value[key], `${path}.${key}`, errors)) return false;
      } else if (schema.additionalProperties === false) {
        return fail(`unknown field ${key}`);
      }
    }
  }
  return true;
}

// Lo stesso sottoinsieme per un altro contratto (il report diagnostico,
// js/diag/recorder.js): null se `value` rispetta `schema`, altrimenti il primo
// errore. Nessuna regola specifica degli eventi v2.
export function validateSchema(value, schema) {
  const errors = [];
  return check(schema, schema, value, '$', errors) ? null : (errors[0] ?? '$: invalid');
}

// Ritorna null se l'evento rispetta il contratto, altrimenti il primo errore.
export function validateEventV2(event, schema = EVENTS_V2_SCHEMA) {
  const errors = [];
  if (!check(schema, schema, event, '$', errors)) return errors[0] ?? '$: invalid';
  if (event.type === 'quick') {
    // Il sottoinsieme JSON Schema condiviso non confronta lunghezze tra campi:
    // questa verifica evita di attribuire un asse alla passata sbagliata.
    if (event.passAxes.length !== event.passes.length) return '$.passAxes: must match passes length';
    if (event.passes.some((value, i) => value === null && event.passAxes[i] !== null)) {
      return '$.passAxes: unverified pass must be null';
    }
    let previous = null;
    for (const a of event.verification?.attempts ?? []) {
      if ((!previous || a.pass !== previous.pass) ? (a.attempt !== 1 || (previous && a.pass <= previous.pass)) : a.attempt !== previous.attempt + 1) {
        return '$.verification.attempts: must follow pass and attempt order';
      }
      if (a.accepted && (!a.off || !a.noise || a.criterion === 'none')) return '$.verification.attempts: accepted needs a measured stability criterion';
      if ((!a.off || !a.noise) && a.criterion !== 'none') return '$.verification.attempts: missing measurement has no stability criterion';
      if ((a.attempt === 1) !== (a.hold === 'not-required')) return '$.verification.attempts: hold must describe the retry only';
      previous = a;
    }
  }
  return null;
}

/* ------------------------------ builders ------------------------------ */

const BOARDS = new Set(['BDM-010', 'BDM-020', 'BDM-030', 'BDM-040', 'BDM-050', 'BDM-060R', 'BDM-060M', 'BDM-060X']);
export const round = (value, digits) => {
  const k = 10 ** digits;
  return Math.round(value * k) / k;
};
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
export const isNum = value => typeof value === 'number' && Number.isFinite(value);
const pct = value => (isNum(value) ? round(clamp(value, 0, 200), 2) : null);
const pair = result => {
  const off = result?.off;
  if (!Array.isArray(off) || off.length !== 2 || !off.every(isNum)) return null;
  return [pct(off[0]), pct(off[1])];
};
// La mediana di un numero pari di report può cadere tra due byte: l'intero
// in mezzi LSB conserva quel valore e il segno. `xy` è già misurato in % da
// summarizeResult; 2.55 converte 1% in 2.55 mezzi LSB, senza altri report HID.
const axesFromXY = xy => {
  if (!Array.isArray(xy) || xy.length !== 2 || !xy.every(stick => Array.isArray(stick) && stick.length === 2 && stick.every(isNum))) return null;
  return xy.map(stick => stick.map(value => clamp(Math.round(value * 2.55), -128, 128)));
};
const axes = result => axesFromXY(result?.xy);
const seconds = ms => (isNum(ms) ? clamp(Math.round(ms / 1000), 0, 3600) : 0);
const count = (value, max = 50) => (Number.isInteger(value) ? clamp(value, 0, max) : 0);
export const board = value => (BOARDS.has(value) ? value : null);
export const firmware = value => (Number.isInteger(value) && value >= 0 && value <= 0xffffffff ? value : null);

function envelope(type, ctx) {
  return { v: 2, type, sid: ctx.sid, seq: ctx.seq, app: TELEMETRY_APP_BUILD };
}
function device(ctx) {
  return { board: board(ctx.board), fw: firmware(ctx.fw) };
}

const QUICK_OUTCOMES = new Set(['centered', 'within-1-step', 'residual', 'residual-deterministic', 'unstable', 'worn',
  'lost-ground', 'worse-than-start', 'catastrophic', 'unverified', 'already-centered', 'preflight', 'moved', 'stalled',
  'disconnected', 'error']);

const VERIFY_CRITERIA = new Set(['stable-fraction', 'baseline-noise', 'legacy', 'none']);
const VERIFY_HOLDS = new Set(['not-required', 'released', 'not-released']);
const RANGE_MISSING = ['coverage', 'left', 'right', 'up', 'down', 'turns', 'reverse'];
const diagnosticPair = value => Array.isArray(value) && value.length === 2 && value.every(isNum) ? value.map(pct) : null;

function verificationFor(value) {
  if (!value || !Array.isArray(value.attempts)) return null;
  const attempts = [];
  for (const a of value.attempts.slice(0, 16)) {
    // Un riepilogo malformato diventa ignoto, senza perdere l'evento Quick.
    const prev = attempts.at(-1);
    if (!a || !Number.isInteger(a.pass) || a.pass < 1 || a.pass > 8 || !Number.isInteger(a.attempt) || a.attempt < 1 || a.attempt > 2
      || !VERIFY_HOLDS.has(a.hold) || !VERIFY_CRITERIA.has(a.criterion)
      || ((!prev || a.pass !== prev.pass) ? (a.attempt !== 1 || (prev && a.pass <= prev.pass)) : a.attempt !== prev.attempt + 1)
      || ((a.attempt === 1) !== (a.hold === 'not-required'))) return null;
    const off = diagnosticPair(a.off), noise = diagnosticPair(a.noise);
    const criterion = off && noise ? a.criterion : 'none';
    attempts.push({ pass: a.pass, attempt: a.attempt, off, noise,
      stableFraction: isNum(a.stableFraction) ? round(clamp(a.stableFraction, 0, 1), 3) : null,
      rawNoise: isNum(a.rawNoise) ? pct(a.rawNoise) : null, hold: a.hold,
      accepted: a.accepted === true && !!off && !!noise && criterion !== 'none', criterion });
  }
  return { baselineNoise: diagnosticPair(value.baselineNoise),
    baselineRawNoise: isNum(value.baselineRawNoise) ? pct(value.baselineRawNoise) : null, attempts };
}

function completionFor(value) {
  if (!value || !Array.isArray(value.reversed) || value.reversed.length !== 2 || !value.reversed.every(v => typeof v === 'boolean')
    || !Array.isArray(value.reverseTurns) || value.reverseTurns.length !== 2 || !value.reverseTurns.every(isNum)
    || !Array.isArray(value.missing) || value.missing.length !== 2 || !value.missing.every(Array.isArray)) return null;
  return { reversed: [...value.reversed], reverseTurns: value.reverseTurns.map(v => round(clamp(v, 0, 100), 1)),
    missing: value.missing.map(list => RANGE_MISSING.filter(reason => list.includes(reason))) };
}

// Una corsa Quick (sessione locale di runQuick + il suo esito). `outcome` è
// quello di runQuick, o dell'aborto locale se la corsa è finita in un errore
// della pagina.
export function buildQuickEvent(ctx, { session, outcome, start = 'normal', committed = false, needsPowerCycle = false, durMs }) {
  const passes = Array.isArray(session?.passes) ? session.passes.slice(0, 8).map(pct) : [];
  return {
    ...envelope('quick', ctx),
    ...device(ctx),
    outcome: QUICK_OUTCOMES.has(outcome) ? outcome : 'error',
    start,
    committed: committed === true,
    needsPowerCycle: needsPowerCycle === true,
    truncated: session?.truncated != null,
    before: pair(session?.before),
    beforeAxes: axes(session?.before),
    after: pair(session?.after),
    afterAxes: axes(session?.after),
    passes,
    passAxes: passes.map((value, i) => value === null ? null : axesFromXY(session?.passXY?.[i])),
    verification: verificationFor(session?.verification),
    durS: seconds(durMs),
  };
}

export function buildGuidedEvent(ctx, { outcome, committed, needsPowerCycle, step, before, after, timeouts, escaped, durMs }) {
  return {
    ...envelope('guided', ctx),
    ...device(ctx),
    outcome,
    committed: committed === true,
    needsPowerCycle: needsPowerCycle === true,
    step: Number.isInteger(step) ? clamp(step, 0, 5) : 0,
    before: pair(before),
    beforeAxes: axes(before),
    after: pair(after),
    afterAxes: axes(after),
    timeouts: count(timeouts),
    escaped: escaped === true,
    durS: seconds(durMs),
  };
}

export function buildRangeEvent(ctx, { outcome, committed, coverage, turns, allEdges, completion, durMs }) {
  const unit = value => (isNum(value) ? round(clamp(value, 0, 1), 2) : 0);
  const turn = value => (isNum(value) ? round(clamp(value, 0, 100), 1) : 0);
  return {
    ...envelope('range', ctx),
    ...device(ctx),
    outcome,
    committed: committed === true,
    coverage: [unit(coverage?.[0]), unit(coverage?.[1])],
    turns: [turn(turns?.[0]), turn(turns?.[1])],
    allEdges: allEdges === true,
    completion: completionFor(completion),
    durS: seconds(durMs),
  };
}

export const NV_STATUSES = new Set(['locked', 'unlocked', 'pending_reboot', 'unknown', 'error']);
export const nvStatusFor = nv => (NV_STATUSES.has(nv?.status) ? nv.status : null);

// Classe dell'esito di un flash, dall'errore di DS5.flash() (flashStage) e
// dallo stato NVS riletto. Mai il messaggio dell'errore: è testo libero.
export function flashResultFor(error, nv) {
  if (!error) return nv?.status === 'locked' || nv?.status === 'pending_reboot' ? 'ok' : 'not-confirmed';
  if (error.nvUnknown) return 'nv-unknown';
  if (error.flashStage === 'unlock') return 'unlock-failed';
  if (error.flashStage === 'lock') return 'lock-failed';
  return 'error';
}

export function buildFlashEvent(ctx, { result, nv, attempt, lock }) {
  return {
    ...envelope('flash', ctx),
    ...device(ctx),
    result,
    nv: nvStatusFor(nv),
    attempt: clamp(Number.isInteger(attempt) ? attempt : 1, 1, 50),
    lock: lock === 'guarded' ? 'guarded' : 'allowed',
  };
}

const LOCK_REASONS = ['poisoned', 'needs-power-cycle', 'catastrophic', 'pinned', 'worse-than-start', 'lost-ground',
  'unverified', 'range-incomplete', 'range-already-closed'];

// Fine di un periodo "non salvato" (vedi createSaveTracker in app.js).
export function buildSaveEvent(ctx, { result, ref, sessions, lock, opens, reminderOpens, cancels, attempts, lastFlash, seen, waitMs }) {
  const codes = new Set((lock?.reasons ?? []).map(r => r.code));
  return {
    ...envelope('save', ctx),
    result,
    ref: Number.isInteger(ref) && ref >= 0 && ref <= 255 ? ref : null,
    sessions: count(sessions),
    lock: ['allowed', 'guarded', 'disabled'].includes(lock?.mode) ? lock.mode : 'allowed',
    reasons: LOCK_REASONS.filter(code => codes.has(code)),
    opens: count(opens),
    reminderOpens: count(reminderOpens),
    cancels: count(cancels),
    attempts: count(attempts),
    lastFlash: lastFlash ?? null,
    seen: seen === true,
    waitS: seconds(waitMs),
  };
}

// Tempo dall'ultima calibrazione (js/telemetry-timeline.js): arrotondato a
// 10 s e fermato a un'ora, null senza calibrazione. È l'unico tempo che esce,
// ed è relativo: mai un orario.
export const sinceCalSFor = ms => (isNum(ms) ? clamp(Math.round(ms / 10_000) * 10, 0, 3600) : null);
const OP_TYPES = ['quick', 'guided', 'range', 'flash', 'reconnect', 'power-cycle'];
const opsSinceFor = ops => {
  if (!Array.isArray(ops)) return null;
  const out = [];
  for (const op of ops) if (OP_TYPES.includes(op) && !out.includes(op)) out.push(op);
  return out.slice(0, 8);
};

// Riassunto di una finestra a riposo (js/calib/rest-noise.js); `timing` è
// timeline.rest(now), alla fine della finestra.
export function buildRestEvent(ctx, { summary, drift, state, discarded, timing = null }) {
  const sinceCalS = sinceCalSFor(timing?.sinceMs);
  return {
    ...envelope('rest', ctx),
    board: board(ctx.board),
    ctx: drift ? 'drift' : 'idle',
    state,
    durS: clamp(Math.round(summary.durMs / 1000), 10, 120),
    reports: summary.reports,
    intervalMs: summary.intervalMs,
    gaps: summary.gaps,
    discarded: count(discarded, 1000),
    sticks: summary.sticks,
    sinceCalS,
    opsSince: sinceCalS === null ? null : opsSinceFor(timing.ops),
    landings: sinceCalS === null ? null : count(timing.landings, 10_000),
  };
}

// Mezzi LSB con segno, come gli assi di Quick e Guided: un rilascio è la
// media di una finestra ferma (0,1 LSB), qui al mezzo LSB.
const halfLsb = value => clamp(Math.round(value * 2), -128, 128);
const LANDING_RECENT = 20;

function stickLandings(list, n, summary) {
  if (!list.length) return { count: count(n, 10_000), median: null, spread: null, firstS: null, lastS: null, recent: [] };
  const lsb = value => round(clamp(value, 0, 256), 2);
  return {
    count: count(n, 10_000),
    median: summary.median.map(halfLsb),
    spread: summary.spreadLsb.map(lsb),
    firstS: sinceCalSFor(list[0].sinceMs),
    lastS: sinceCalSFor(list.at(-1).sinceMs),
    recent: list.slice(-LANDING_RECENT).map(l => ({ axes: l.landAxes.map(halfLsb), sinceCalS: sinceCalSFor(l.sinceMs) })),
  };
}

// Dove si fermano gli stick dopo ogni rilascio, dall'ultima calibrazione
// (timeline.pending). Mediana e dispersione da summarizeLandings sui rilasci
// tenuti (i più recenti), `count` su tutti.
export function buildLandingEvent(ctx, { trigger, ref, sinceMs, ops, counts, landings }) {
  const list = (landings ?? []).filter(l => l && Array.isArray(l.landAxes) && l.landAxes.length === 2 && l.landAxes.every(isNum));
  const summary = summarizeLandings(list);
  const sinceCalS = sinceCalSFor(sinceMs);
  return {
    ...envelope('landing', ctx),
    board: board(ctx.board),
    trigger: trigger === 'count' ? 'count' : 'left',
    ref: Number.isInteger(ref) && ref >= 0 && ref <= 255 ? ref : null,
    sinceCalS,
    opsSince: sinceCalS === null ? null : opsSinceFor(ops),
    sticks: ['left', 'right'].map(stick => {
      const mine = list.filter(l => l.stick === stick);
      return stickLandings(mine, Math.max(counts?.[stick] ?? 0, mine.length), summary[stick]);
    }),
  };
}

/* ------------------------------ invio ------------------------------ */

// Un evento che non rispetta il contratto non parte: ritorna false senza
// chiamare fetch. Un 4xx/5xx lancia, come v1.
export async function uploadEventV2(event, options = {}) {
  if (validateEventV2(event) !== null) return false;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const endpoint = options.endpoint ?? EVENTS_V2_ENDPOINT;
  const signal = options.signal
    ?? (globalThis.AbortSignal?.timeout ? AbortSignal.timeout(options.timeoutMs ?? 4000) : undefined);
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(event),
    keepalive: true,
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`Telemetry v2 rejected with HTTP ${response.status}`);
  return true;
}
