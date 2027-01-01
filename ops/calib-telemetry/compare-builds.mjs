#!/usr/bin/env node
// Confronto fra due coorti di telemetria (build e/o giorni di ricezione).
// Locale e deterministico: stessi file, stesse opzioni, stesso seme → stesso
// risultato. Descrive, non decide e non agisce; non esce mai un sid.
//
// Le definizioni stanno qui una volta sola:
//   visita        un sid, cioè un caricamento di pagina
//   misurata      calibrazione applicata con entrambi gli stick letti alla fine
//   risultato     il peggiore dei due stick
//   zona          livello di lattice.js del peggiore dei due stick all'inizio
// Soglie da lattice.js, esito del salvataggio da events-report.mjs, regole v1 da
// quality-report.mjs.
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { CENTERED_MAX, GRID_TABLE, GUIDED_ONLY_MIN, isWithinOneStep, tierForOffset } from '../../js/calib/lattice.js';
import { DEFAULT_EVENTS_CONFIG, parseEventLines, savingOutcome } from './events-report.mjs';
import { DEFAULT_REPORT_CONFIG, assertDistinctInputOutput, buildQualityReport, writeReportAtomic } from './quality-report.mjs';

export const COMPARE_SCHEMA = 'sense-calibrator.compare-builds.v1';
export const DEFAULT_COMPARE_CONFIG = Object.freeze({
  minimumCohortSize: DEFAULT_EVENTS_CONFIG.minimumCohortSize,
  resamples: 2000,
  seed: 20270101,
});

// Rilasci usciti senza cambiare TELEMETRY_APP_BUILD: l'evento non li distingue.
// Si aggiunge una riga a ogni rilascio che tiene il numero di build. Il giorno
// è quello di uscita; una pagina già aperta o in cache resta alla versione prima.
export const RELEASES_BY_BUILD = Object.freeze({
  20261001: [['2026-10-01', 'Range completion explained'], ['2026-10-05', 'onboarding and result copy']],
  20261013: [['2026-10-12', 'time since calibration, landing'], ['2026-10-16', 'contact fault advice, sampling changes']],
  20261219: [
    ['2026-12-19', 'Quick offered before Guided below 15%'],
    ['2026-12-22', 'new design, retry advice, flows split into modules'],
    ['2026-12-23', 'advice for a stick stuck at the edge'],
    ['2026-12-25', 'pinned-axis advice, Guided Close fix, page load'],
    ['2026-12-28', 'translations and much shorter copy'],
  ],
});

// Regole di rollback v1 approvate. Coorte: partenza peggiore > 1.24, fw 1234 fuori.
export const ROLLBACK_RULES = Object.freeze([
  Object.freeze({ minRuns: 400, passBelow: 0.704, worsenedAbove: 0.064 }),
  Object.freeze({ minRuns: 150, passBelow: 0.66, worsenedAbove: 0.08 }),
]);

// Sotto questo numero di visite con (o senza) l'evento il bootstrap dà
// intervalli troppo stretti, fino a [0, 0]: si usa Wilson contando le visite.
const SPARSE_VISITS = 5;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const isCalibration = e => e.type === 'quick' || e.type === 'guided' || e.type === 'range';

const round = (v, digits = 4) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10 ** digits) / 10 ** digits);
const inc = (obj, key, by = 1) => { obj[key] = (obj[key] ?? 0) + by; };
const sorted = obj => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const worst = pair => (Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite) ? Math.max(...pair) : null);
const dayNumber = day => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
const dayText = n => new Date(n * DAY_MS).toISOString().slice(0, 10);
const weekOf = day => { const n = dayNumber(day); return dayText(n - ((n + 3) % 7)); }; // lunedì
const zoneOf = e => tierForOffset(worst(e.before))?.id ?? 'unknown';
export const ZONES = Object.freeze([...GRID_TABLE.map(r => r.id), 'unknown']);

/* ------------------------------- coorti -------------------------------- */

const validDay = day => DAY_RE.test(day) && Number.isFinite(dayNumber(day)) && dayText(dayNumber(day)) === day;

function normalizeSide(side, name) {
  const { apps = null, from = null, to = null } = side ?? {};
  if (!apps?.length && !from && !to) throw new Error(`${name}: choose a build, a day range or both`);
  for (const d of [from, to]) if (d !== null && !validDay(d)) throw new Error(`${name}: days must be real dates, YYYY-MM-DD`);
  if (from && to && from > to) throw new Error(`${name}: the first day is after the last`);
  return { apps: apps?.length ? [...apps].sort((a, b) => a - b) : null, from, to };
}
const inRange = (side, day) => (!side.from || day >= side.from) && (!side.to || day <= side.to);
const inSide = (side, e) => (!side.apps || side.apps.includes(e.app)) && inRange(side, e.receivedDay);

// Una riga identica arrivata due volte (stesso sid e seq, stesso contenuto) è un
// invio ripetuto: se ne tiene una e si conta. Se il contenuto differisce
// restano entrambe, contate come conflitto.
function withoutRepeats(events) {
  const seen = new Map();
  const kept = [];
  let duplicates = 0;
  let conflicts = 0;
  for (const e of events) {
    const key = `${e.sid}:${e.seq}`;
    const { receivedDay, ...body } = e;
    const first = seen.get(key);
    if (first && isDeepStrictEqual(first, body)) { duplicates += 1; continue; }
    if (first) conflicts += 1; else seen.set(key, body);
    kept.push(e);
  }
  return { kept, duplicates, conflicts };
}

function groupVisits(events) {
  const bySid = new Map();
  for (const e of events) {
    if (!bySid.has(e.sid)) bySid.set(e.sid, []);
    bySid.get(e.sid).push(e);
  }
  // Ordine per sid, non per riga: il bootstrap non dipende dall'ordine del file.
  return [...bySid.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, list]) => list.sort((a, b) => a.seq - b.seq));
}

/* ------------------------------ misure --------------------------------- */

// id, unità del denominatore, etichetta. I valori li produce `tally`.
export const METRICS = Object.freeze([
  ['quick.centered', 'run', `Quick: measured, below ${CENTERED_MAX}%`],
  ['quick.withinOneStep', 'run', 'Quick: measured, at or below 1.25%'],
  ['quick.severe', 'run', `Quick: measured, ${GUIDED_ONLY_MIN}% or more`],
  ['quick.committed', 'run', 'Quick: applied, of all Quick events'],
  ['quick.preflight', 'run', 'Quick: blocked by preflight, of all Quick events'],
  ['visit.quickFirstCentered', 'visit', `First Quick result below ${CENTERED_MAX}%`],
  ['visit.quickLastCentered', 'visit', `Last Quick result below ${CENTERED_MAX}%`],
  ['visit.quickFirstWithin', 'visit', 'First Quick result within one step'],
  ['visit.quickLastWithin', 'visit', 'Last Quick result within one step'],
  ['visit.quickAnySevere', 'visit', `Any Quick result ${GUIDED_ONLY_MIN}% or more`],
  ['visit.quickLastSevere', 'visit', `Last Quick result ${GUIDED_ONLY_MIN}% or more`],
  ['visit.preflight', 'visit', 'Preflight block, of visits with a Quick event'],
  ['visit.preflightThenQuick', 'visit', 'Quick applied after the first block'],
  ['guided.committed', 'run', 'Guided: applied, of started'],
  ['guided.withinPerStart', 'run', 'Guided: within one step, of started'],
  ['guided.withinMeasured', 'run', 'Guided: within one step, of measured'],
  ['guided.startedBelow15', 'run', `Guided: started below ${GUIDED_ONLY_MIN}%, of known starts`],
  ['visit.guidedStarted', 'visit', 'Guided started, of visits that calibrate'],
  ['visit.guidedCommitted', 'visit', 'Guided applied at least once, of visits that start it'],
  ['visit.guidedLastWithin', 'visit', 'Last Guided result within one step'],
  ['range.complete', 'run', 'Range: complete, of all Range events'],
  ['range.error', 'run', 'Range: error, of all Range events'],
  ['visit.rangeComplete', 'visit', 'Range complete at least once, of visits with Range'],
  ['flash.ok', 'run', 'Write: confirmed, of attempts'],
  ['save.saved', 'run', 'Saved, of applied calibrations not replaced'],
  ['save.unknown', 'run', 'Save unknown, of applied calibrations not replaced'],
  ['visit.saved', 'visit', 'Something saved, of visits that applied'],
].map(([id, unit, label]) => Object.freeze({ id, unit, label })));

// Misure corrette per la zona di partenza.
const ADJUSTED = ['quick.centered', 'quick.withinOneStep', 'quick.severe', 'guided.committed', 'guided.withinPerStart'];

const FAILURES = Object.freeze([
  ['quickNotWithin', 'Quick measured, not within one step'],
  ['quickSevere', `Quick measured, ${GUIDED_ONLY_MIN}% or more`],
  ['preflight', 'Quick blocked by preflight'],
  ['guidedNotApplied', 'Guided started, not applied'],
  ['rangeError', 'Range error'],
]);

function rangeErrorKind(e) {
  if (e.committed) return 'end-failed-after-send';
  return e.durS === 0 && !e.completion ? 'start-not-accepted' : 'interrupted';
}

// Somma per visita: { chiave: [successi, totale] }. Le chiavi "misura|zona"
// servono alla correzione per la partenza.
function tally(list, tables) {
  const sums = new Map();
  const failures = {};
  const add = (key, hit) => {
    const s = sums.get(key) ?? sums.set(key, [0, 0]).get(key);
    s[0] += hit ? 1 : 0;
    s[1] += 1;
  };
  const addZoned = (key, hit, zone) => { add(key, hit); add(`${key}|${zone}`, hit); };
  const fail = (key, hit) => { if (hit) inc(failures, key); };
  const quick = list.filter(e => e.type === 'quick');
  const guided = list.filter(e => e.type === 'guided');
  const range = list.filter(e => e.type === 'range');
  const saves = list.filter(e => e.type === 'save');

  const quickResults = [];
  for (const e of quick) {
    inc(tables.quickOutcomes, e.outcome);
    add('quick.committed', e.committed);
    add('quick.preflight', e.outcome === 'preflight');
    fail('preflight', e.outcome === 'preflight');
    if (!e.committed) continue;
    const after = worst(e.after);
    if (after === null) { tables.unmeasured.quick += 1; continue; }
    const zone = zoneOf(e);
    quickResults.push(after);
    addZoned('quick.centered', after < CENTERED_MAX, zone);
    addZoned('quick.withinOneStep', isWithinOneStep(after), zone);
    addZoned('quick.severe', after >= GUIDED_ONLY_MIN, zone);
    fail('quickNotWithin', !isWithinOneStep(after));
    fail('quickSevere', after >= GUIDED_ONLY_MIN);
  }
  if (quickResults.length) {
    const first = quickResults[0];
    const last = quickResults.at(-1);
    add('visit.quickFirstCentered', first < CENTERED_MAX);
    add('visit.quickLastCentered', last < CENTERED_MAX);
    add('visit.quickFirstWithin', isWithinOneStep(first));
    add('visit.quickLastWithin', isWithinOneStep(last));
    add('visit.quickAnySevere', quickResults.some(v => v >= GUIDED_ONLY_MIN));
    add('visit.quickLastSevere', last >= GUIDED_ONLY_MIN);
  }
  if (quick.length) {
    const block = quick.find(e => e.outcome === 'preflight');
    add('visit.preflight', Boolean(block));
    if (block) add('visit.preflightThenQuick', quick.some(e => e.committed && e.seq > block.seq));
  }

  const guidedResults = [];
  for (const e of guided) {
    const zone = zoneOf(e);
    const before = worst(e.before);
    const after = e.committed ? worst(e.after) : null;
    const within = after !== null && isWithinOneStep(after);
    inc(tables.guidedOutcomes, e.outcome);
    for (const row of [tables.guidedByZone[zone], (tables.guidedByStep[e.step] ??= { started: 0, applied: 0, measured: 0, withinOneStep: 0 })]) {
      row.started += 1;
      if (e.committed) row.applied += 1;
      if (after !== null) row.measured += 1;
      if (within) row.withinOneStep += 1;
    }
    addZoned('guided.committed', e.committed, zone);
    addZoned('guided.withinPerStart', within, zone);
    if (before === null) tables.unknownStart.guided += 1;
    else add('guided.startedBelow15', before < GUIDED_ONLY_MIN);
    fail('guidedNotApplied', !e.committed);
    if (after !== null) { guidedResults.push(after); add('guided.withinMeasured', within); }
    else if (e.committed) tables.unmeasured.guided += 1;
  }
  if (list.some(isCalibration)) add('visit.guidedStarted', guided.length > 0);
  if (guided.length) add('visit.guidedCommitted', guided.some(e => e.committed));
  if (guidedResults.length) add('visit.guidedLastWithin', isWithinOneStep(guidedResults.at(-1)));

  for (const e of range) {
    inc(tables.rangeOutcomes, e.outcome);
    if (e.outcome === 'error') inc(tables.rangeErrors, rangeErrorKind(e));
    add('range.complete', e.outcome === 'complete');
    add('range.error', e.outcome === 'error');
    fail('rangeError', e.outcome === 'error');
  }
  if (range.length) add('visit.rangeComplete', range.some(e => e.outcome === 'complete'));

  for (const e of list) {
    if (e.type !== 'flash') continue;
    inc(tables.flashResults, e.result);
    add('flash.ok', e.result === 'ok');
  }
  const reasons = list.filter(e => isCalibration(e) && e.committed).map(e => savingOutcome(e, saves).reason);
  for (const reason of reasons) {
    inc(tables.saveOutcomes, reason);
    if (reason === 'superseded') continue;
    add('save.saved', reason === 'saved');
    add('save.unknown', reason === 'unknown');
  }
  if (reasons.length) add('visit.saved', reasons.includes('saved'));
  return { sums, failures };
}

const emptyRow = () => ({ started: 0, applied: 0, measured: 0, withinOneStep: 0 });
const emptyTables = () => ({
  quickOutcomes: {}, guidedOutcomes: {}, rangeOutcomes: {}, rangeErrors: {}, flashResults: {}, saveOutcomes: {},
  guidedByZone: Object.fromEntries(ZONES.map(z => [z, emptyRow()])), guidedByStep: {},
  unmeasured: { quick: 0, guided: 0 }, unknownStart: { guided: 0 },
});

/* ------------------------------ incertezza ------------------------------ */

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Si ricampionano visite intere, non passate: chi ripete dieci volte pesa come
// un blocco solo. Le stesse estrazioni servono a tutte le misure.
function bootstrap(perVisit, resamples, seed) {
  const series = new Map();
  perVisit.forEach(({ sums }, v) => {
    for (const [key, [k, n]] of sums) {
      if (!series.has(key)) series.set(key, { k: 0, n: 0, visits: 0, hit: 0, miss: 0, rows: [], K: new Float64Array(resamples), N: new Float64Array(resamples) });
      const s = series.get(key);
      s.k += k; s.n += n; s.visits += 1;
      if (k > 0) s.hit += 1;
      if (k < n) s.miss += 1;
      s.rows.push([v, k, n]);
    }
  });
  const random = mulberry32(seed);
  const weight = new Uint32Array(perVisit.length);
  for (let b = 0; b < resamples; b++) {
    weight.fill(0);
    for (let i = 0; i < perVisit.length; i++) weight[Math.floor(random() * perVisit.length)] += 1;
    for (const s of series.values()) {
      for (const [v, k, n] of s.rows) { s.K[b] += weight[v] * k; s.N[b] += weight[v] * n; }
    }
  }
  return series;
}

function percentiles(values) {
  const s = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return null;
  const q = p => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
  return [q(0.025), q(0.975)];
}
function wilson(p, n) {
  const z = 1.959964;
  const c = (p + z * z / (2 * n)) / (1 + z * z / n);
  const h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n);
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
const isSparse = s => Math.min(s.hit, s.miss) < SPARSE_VISITS;

// Il minimo di coorte conta le visite, non le passate: dieci passate di una
// visita sola non fanno un gruppo.
function estimate(s, minimum) {
  if (!s) return { k: 0, n: 0, visits: 0, rate: null, interval: null, method: null };
  const base = { k: s.k, n: s.n, visits: s.visits };
  if (s.visits < minimum) return { ...base, rate: null, interval: null, method: null };
  const rate = s.k / s.n;
  return isSparse(s)
    ? { ...base, rate, interval: wilson(rate, s.visits), method: 'wilson-visits' }
    : { ...base, rate, interval: percentiles(Array.from(s.K, (k, b) => k / s.N[b])), method: 'bootstrap-visits' };
}

function difference(before, after, sb, sa) {
  if (before.rate === null || after.rate === null) return null;
  const value = after.rate - before.rate;
  if (before.method === 'bootstrap-visits' && after.method === 'bootstrap-visits') {
    return { value, interval: percentiles(Array.from(sa.K, (k, b) => k / sa.N[b] - sb.K[b] / sb.N[b])) };
  }
  // Un lato è troppo raro per il bootstrap: si combinano i due intervalli (Newcombe).
  const [lb, ub] = before.interval;
  const [la, ua] = after.interval;
  return {
    value,
    interval: [value - Math.hypot(after.rate - la, ub - before.rate), value + Math.hypot(ua - after.rate, before.rate - lb)],
  };
}

// Atteso: la resa di "before" in ogni zona, pesata sulle partenze di "after".
// Una zona senza abbastanza visite in "before" non ha riferimento: esce sia
// dall'osservato sia dall'atteso, e le sue passate sono contate.
function adjust(metric, seriesBefore, seriesAfter, minimum) {
  const zones = [];
  let uncovered = 0;
  for (const zone of ZONES) {
    const a = seriesAfter.get(`${metric}|${zone}`);
    const b = seriesBefore.get(`${metric}|${zone}`);
    if (!a) continue;
    if (!b || b.visits < minimum) { uncovered += a.n; continue; }
    zones.push({ zone, a, b });
  }
  const n = zones.reduce((t, z) => t + z.a.n, 0);
  const visits = seriesAfter.get(metric)?.visits ?? 0;
  const base = { metric, n, uncovered, zones: zones.map(z => z.zone) };
  if (!zones.length || visits < minimum) return { ...base, observed: null, expected: null, gap: null, interval: null, sparse: null };
  const at = pick => {
    let obs = 0; let exp = 0; let total = 0;
    for (const z of zones) {
      const [ak, an, bk, bn] = pick(z);
      if (!bn) continue;
      obs += ak; exp += an * bk / bn; total += an;
    }
    return [obs / total, exp / total];
  };
  const [observed, expected] = at(z => [z.a.k, z.a.n, z.b.k, z.b.n]);
  const sparse = isSparse(seriesBefore.get(metric)) || isSparse(seriesAfter.get(metric));
  const gaps = sparse ? null : Array.from(zones[0].a.K, (_, i) => {
    const [o, x] = at(z => [z.a.K[i], z.a.N[i], z.b.K[i], z.b.N[i]]);
    return o - x;
  });
  return { ...base, observed, expected, gap: observed - expected, interval: gaps && percentiles(gaps), sparse };
}

function concentration(perVisit) {
  return Object.fromEntries(FAILURES.map(([id, label]) => {
    const counts = perVisit.map(v => v.failures[id] ?? 0).filter(Boolean).sort((a, b) => b - a);
    const top = k => counts.slice(0, k).reduce((a, b) => a + b, 0);
    return [id, { label, failures: top(counts.length), visits: counts.length, top1: top(1), top3: top(3), top5: top(5) }];
  }));
}

/* --------------------------- rilasci e rollback -------------------------- */

export function releaseMix(events) {
  const out = [];
  const days = new Map();
  for (const e of events) {
    const d = days.get(e.app) ?? days.set(e.app, [e.receivedDay, e.receivedDay]).get(e.app);
    if (e.receivedDay < d[0]) d[0] = e.receivedDay;
    if (e.receivedDay > d[1]) d[1] = e.receivedDay;
  }
  for (const [app, [first, last]] of [...days].sort(([a], [b]) => a - b)) {
    const releases = RELEASES_BY_BUILD[app] ?? [];
    // In vigore nell'intervallo: uscito entro l'ultimo giorno e non sostituito prima del primo.
    const live = releases.filter(([day], i) => day <= last && !(releases[i + 1] && releases[i + 1][0] < first));
    if (live.length > 1) out.push({ app, releases: live.map(([day, change]) => ({ day, change })) });
  }
  return out;
}

function v1Window(side, events) {
  const days = events.map(e => e.receivedDay).sort();
  return {
    from: side.from ?? days[0] ?? null,
    to: side.to ?? days.at(-1) ?? null,
    derivedFromBuild: Boolean(side.apps),
  };
}

// Le righe v1 non hanno build né visita: si scelgono per giorno di ricezione.
function readSessions(text) {
  const rows = [];
  const input = { lines: 0, undated: 0 };
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    input.lines += 1;
    let record = null;
    try { record = JSON.parse(line); } catch { /* contata sotto */ }
    const time = typeof record?.receivedAt === 'string' ? Date.parse(record.receivedAt) : NaN;
    if (!Number.isFinite(time)) { input.undated += 1; continue; }
    rows.push({ line, record, day: new Date(time).toISOString().slice(0, 10) });
  }
  return { rows, input };
}

export function rollbackCheck(rows, window, minimumCohortSize) {
  const chosen = rows.filter(r => (!window.from || r.day >= window.from) && (!window.to || r.day <= window.to));
  const report = buildQualityReport(chosen.map(r => r.line).join('\n'), { minimumCohortSize });
  const m = report.cohorts.matched.metrics;
  // Il superamento conta solo DOPO la prima passata: quello della prima è
  // l'errore di cattura, che nessuna regola di arresto può evitare.
  const crossed = { afterFirstPass: 0, onFirstPass: 0, unreadable: 0 };
  for (const { record } of chosen) {
    if (DEFAULT_REPORT_CONFIG.excludeFirmware.includes(record.fw) || Date.parse(record.receivedAt) < Date.parse(DEFAULT_REPORT_CONFIG.excludeReceivedBefore)) continue;
    const start = worst(record.before?.off);
    const end = worst(record.after?.off);
    const passes = record.passes;
    if (start === null || end === null || !Array.isArray(passes) || !passes.length || !passes.every(Number.isFinite)) { crossed.unreadable += 1; continue; }
    if (start >= GUIDED_ONLY_MIN) continue;
    if (passes[0] >= GUIDED_ONLY_MIN) crossed.onFirstPass += 1;
    else if (end >= GUIDED_ONLY_MIN || passes.some(p => p >= GUIDED_ONLY_MIN)) crossed.afterFirstPass += 1;
  }
  const passRate = m.sessions ? m.passingAfter / m.sessions : null;
  const worsenedRate = m.sessions ? m.worseThanStart / m.sessions : null;
  const rule = ROLLBACK_RULES.find(r => m.sessions >= r.minRuns) ?? null;
  const reasons = [];
  if (crossed.afterFirstPass) reasons.push(`${crossed.afterFirstPass} run(s) started below 15% and crossed it after the first pass`);
  if (rule && passRate < rule.passBelow) reasons.push(`pass rate under ${(rule.passBelow * 100).toFixed(1)}% at n >= ${rule.minRuns}`);
  if (rule && worsenedRate > rule.worsenedAbove) reasons.push(`worsened above ${(rule.worsenedAbove * 100).toFixed(1)}% at n >= ${rule.minRuns}`);
  return {
    window,
    sessions: chosen.length,
    invalid: report.input.invalidRecordLines + report.sessions.invalidMeasurements,
    excludedFirmware: report.input.excludedFirmware,
    excludedBeforeGuard: report.input.excludedBeforeGuard,
    matched: m.sessions,
    passing: m.passingAfter,
    passRate: m.ratesSuppressed ? null : passRate,
    worsened: m.worseThanStart,
    worsenedRate: m.ratesSuppressed ? null : worsenedRate,
    crossed15: crossed,
    rule,
    status: crossed.afterFirstPass ? 'immediate-rule-met' : reasons.length ? 'revert-rule-met' : rule ? 'no-rule-met' : 'too-few-runs',
    reasons,
  };
}

/* ------------------------------- confronto ------------------------------- */

const roundEstimate = e => ({ ...e, rate: round(e.rate), interval: e.interval?.map(v => round(v)) ?? null });

export function compareCohorts({ eventsText, sessionsText = null, before, after, ...options }) {
  const config = { ...DEFAULT_COMPARE_CONFIG, ...options };
  const sides = { before: normalizeSide(before, 'before'), after: normalizeSide(after, 'after') };
  const parsed = parseEventLines(eventsText);
  const { kept, duplicates, conflicts } = withoutRepeats(parsed.events);
  if (!kept.length) throw new Error('no valid v2 events in the input');
  const fileDays = kept.reduce((d, e) => [e.receivedDay < d[0] ? e.receivedDay : d[0], e.receivedDay > d[1] ? e.receivedDay : d[1]], ['9999-12-31', '0000-01-01']);
  const byApp = {};
  const selected = { before: [], after: [] };
  let notSelected = 0;
  for (const e of kept) {
    inc(byApp, e.app);
    const b = inSide(sides.before, e);
    const a = inSide(sides.after, e);
    if (a && b) throw new Error('the two cohorts overlap: no event may be on both sides');
    if (b) selected.before.push(e);
    else if (a) selected.after.push(e);
    else notSelected += 1;
  }

  const warnings = [];
  const cohorts = {};
  const series = {};
  const v1 = sessionsText === null ? null : readSessions(sessionsText);
  for (const [i, name] of ['before', 'after'].entries()) {
    const side = sides[name];
    const events = selected[name];
    if (!events.length) warnings.push(`${name}: no events match this cohort`);
    const visits = groupVisits(events);
    const tables = emptyTables();
    const perVisit = visits.map(list => tally(list, tables));
    series[name] = bootstrap(perVisit, config.resamples, config.seed + i);

    const weeks = {};
    for (const list of visits) inc(weeks, weekOf(list.reduce((d, e) => (e.receivedDay < d ? e.receivedDay : d), list[0].receivedDay)));
    const seenDays = events.map(e => e.receivedDay).sort();
    // I giorni chiesti contano anche se vuoti, ma non oltre quelli nel file.
    const first = side.from ? (side.from > fileDays[0] ? side.from : fileDays[0]) : seenDays[0];
    const last = side.to ? (side.to < fileDays[1] ? side.to : fileDays[1]) : seenDays.at(-1);
    const days = events.length ? dayNumber(last) - dayNumber(first) + 1 : 0;
    const sids = new Set(events.map(e => e.sid));
    const own = new Set(events);
    const cut = new Set(kept.filter(e => sids.has(e.sid) && !own.has(e)).map(e => e.sid)).size;
    const sameDays = new Set(kept.filter(e => events.length && e.receivedDay >= first && e.receivedDay <= last).map(e => e.sid));
    const otherVisits = [...sameDays].filter(s => !sids.has(s)).length;
    const mixed = releaseMix(events);
    const apps = [...new Set(events.map(e => e.app))].sort((a, b) => a - b);

    for (const m of mixed) warnings.push(`${name}: build ${m.app} mixes ${m.releases.length} releases (${m.releases.map(r => r.day).join(', ')}); events cannot tell them apart, and cached pages blur the days`);
    if (apps.length > 1) warnings.push(`${name}: ${apps.length} builds in one cohort (${apps.join(', ')})`);
    if (cut) warnings.push(`${name}: ${cut} visit(s) also have events outside this cohort, so first and last results may be incomplete`);

    cohorts[name] = {
      selection: side, apps, days: { first: first ?? null, last: last ?? null, count: days },
      events: sorted(events.reduce((o, e) => { inc(o, e.type); return o; }, {})),
      visits: visits.length,
      visitsThatCalibrate: visits.filter(l => l.some(isCalibration)).length,
      visitsPerWeek: days >= 7 ? round(visits.length / days * 7, 1) : null,
      visitsByWeek: sorted(weeks),
      otherBuildVisitsSameDays: otherVisits,
      visitsCutBySelection: cut,
      mixedReleases: mixed,
      ...tables,
      quickOutcomes: sorted(tables.quickOutcomes), guidedOutcomes: sorted(tables.guidedOutcomes),
      rangeOutcomes: sorted(tables.rangeOutcomes), rangeErrors: sorted(tables.rangeErrors),
      flashResults: sorted(tables.flashResults), saveOutcomes: sorted(tables.saveOutcomes),
      concentration: concentration(perVisit),
      rollbackV1: v1 && events.length ? rollbackCheck(v1.rows, v1Window(side, events), config.minimumCohortSize) : null,
    };
    if (cohorts[name].rollbackV1?.window.derivedFromBuild && otherVisits) {
      warnings.push(`${name}: v1 has no build; its rollback window is chosen by day, and ${otherVisits} of ${sameDays.size} v2 visits on those days are not in this cohort`);
    }
  }

  const [wb, wa] = [cohorts.before.rollbackV1?.window, cohorts.after.rollbackV1?.window];
  if (wb && wa && wb.from <= wa.to && wa.from <= wb.to) warnings.push('the two v1 windows share some days, so the rollback figures of the two sides share sessions; give day ranges that do not overlap to separate them');

  const metrics = METRICS.map(({ id, unit, label }) => {
    const sb = series.before.get(id);
    const sa = series.after.get(id);
    const b = estimate(sb, config.minimumCohortSize);
    const a = estimate(sa, config.minimumCohortSize);
    const d = difference(b, a, sb, sa);
    return {
      id, unit, label, before: roundEstimate(b), after: roundEstimate(a),
      difference: d && { value: round(d.value), interval: d.interval.map(v => round(v)) },
    };
  });
  const adjusted = ADJUSTED.map(id => {
    const r = adjust(id, series.before, series.after, config.minimumCohortSize);
    return { ...r, observed: round(r.observed), expected: round(r.expected), gap: round(r.gap), interval: r.interval?.map(v => round(v)) ?? null };
  });
  const startMix = Object.fromEntries([['quick', 'quick.withinOneStep'], ['guided', 'guided.committed']].map(([type, key]) => [type,
    Object.fromEntries(ZONES.map(z => [z, { before: series.before.get(`${key}|${z}`)?.n ?? 0, after: series.after.get(`${key}|${z}`)?.n ?? 0 }]))]));

  const invalid = parsed.input.invalidJson + parsed.input.invalidEvent;
  if (invalid) warnings.push(`${invalid} v2 line(s) break the contract: counted, not interpreted`);
  if (duplicates || conflicts) warnings.push(`repeated sid and seq: ${duplicates} identical line(s) counted once, ${conflicts} different line(s) kept`);
  if (v1?.input.undated) warnings.push(`${v1.input.undated} v1 line(s) without a readable date: in no cohort`);

  return {
    schema: COMPARE_SCHEMA,
    config,
    input: { events: { ...parsed.input, duplicates, conflicts, notSelected, byApp: sorted(byApp), days: fileDays }, sessions: v1?.input ?? null },
    warnings, cohorts, metrics, startMix, adjusted,
  };
}

/* -------------------------------- tabella -------------------------------- */

const pct = v => (v === null ? '-' : `${(v * 100).toFixed(1)}%`);
const pp = v => `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)}`;
const cell = e => `${e.k}/${e.n}${e.rate === null ? '' : ` ${pct(e.rate)} [${e.interval.map(v => (v * 100).toFixed(0)).join('-')}]${e.method === 'wilson-visits' ? '*' : ''}`}`;
const counts = o => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => String(r[i]).length)));
  return rows.map(r => r.map((c, i) => String(c).padEnd(widths[i])).join('  ').trimEnd());
}

export function formatComparison(r) {
  const { before: B, after: A } = r.cohorts;
  const name = c => `${c.selection.apps?.join('+') ?? 'any build'}, ${c.days.first ?? '-'} to ${c.days.last ?? '-'}`;
  const out = [`before: ${name(B)}`, `after:  ${name(A)}`, ''];
  for (const w of r.warnings) out.push(`! ${w}`);
  if (r.warnings.length) out.push('');

  const rows = [['Metric', 'Before', 'After', 'Difference (pp)']];
  rows.push(['Visits (that calibrate)', `${B.visits} (${B.visitsThatCalibrate})`, `${A.visits} (${A.visitsThatCalibrate})`, '']);
  rows.push(['Visits per week', B.visitsPerWeek ?? '-', A.visitsPerWeek ?? '-', '']);
  for (const unit of ['run', 'visit']) {
    rows.push([unit === 'run' ? '-- per run' : '-- per visit', '', '', '']);
    for (const m of r.metrics.filter(x => x.unit === unit)) {
      const d = m.difference;
      rows.push([m.label, cell(m.before), cell(m.after), d ? `${pp(d.value)} [${d.interval.map(pp).join(' to ')}]` : '']);
    }
  }
  out.push(...table(rows), '95% intervals resample whole visits. * too few visits with or without the event: Wilson on visits.', '');

  out.push('Start mix: expected = before\'s rate in each start zone, weighted by after\'s starts');
  out.push(...table([['Metric', 'Observed', 'Expected', 'Gap (pp)', 'n', 'No reference'],
    ...r.adjusted.map(a => [r.metrics.find(m => m.id === a.metric).label, pct(a.observed), pct(a.expected),
      a.gap === null ? '-' : `${pp(a.gap)}${a.interval ? ` [${a.interval.map(pp).join(' to ')}]` : ' (too rare for an interval)'}`, a.n, a.uncovered])]), '');

  const minimum = r.config.minimumCohortSize;
  const guidedCell = row => (row?.started ? `${row.applied}/${row.started} applied, ${row.withinOneStep} within` : '-');
  out.push('Guided by start zone and by last step reached');
  out.push(...table([['Group', 'Before', 'After'],
    ...ZONES.filter(z => B.guidedByZone[z].started + A.guidedByZone[z].started).map(z => [z, guidedCell(B.guidedByZone[z]), guidedCell(A.guidedByZone[z])]),
    ...[...new Set([...Object.keys(B.guidedByStep), ...Object.keys(A.guidedByStep)])].sort().map(s => [`step ${s}`, guidedCell(B.guidedByStep[s]), guidedCell(A.guidedByStep[s])])]), '');

  out.push('Concentration: failures (visits), share from the top 1 / 3 / 5 visits');
  const conc = c => `${c.failures} (${c.visits})${c.visits >= minimum ? ` ${[c.top1, c.top3, c.top5].map(t => `${Math.round(t / c.failures * 100)}%`).join(' / ')}` : ''}`;
  out.push(...table([['Failure', 'Before', 'After'], ...FAILURES.map(([id, label]) => [label, conc(B.concentration[id]), conc(A.concentration[id])])]), '');

  for (const [label, c] of [['before', B], ['after', A]]) {
    out.push(`${label} counts`,
      `  quick: ${counts(c.quickOutcomes)}; applied without a full reading ${c.unmeasured.quick}`,
      `  guided: ${counts(c.guidedOutcomes)}; applied without a full reading ${c.unmeasured.guided}; start unknown ${c.unknownStart.guided}`,
      `  range: ${counts(c.rangeOutcomes)}; errors: ${counts(c.rangeErrors)}`,
      `  write: ${counts(c.flashResults)}`, `  save: ${counts(c.saveOutcomes)}`,
      `  visits by week: ${counts(c.visitsByWeek)}`);
  }
  out.push('', 'v1 rollback rules (matched: start above 1.24%, fw 1234 excluded). Reported only; the decision is the maintainer\'s.');
  for (const [label, c] of [['before', B], ['after', A]]) {
    const v = c.rollbackV1;
    if (!v) { out.push(`  ${label}: not computed`); continue; }
    out.push(`  ${label}: ${v.status}; ${v.window.from} to ${v.window.to}${v.window.derivedFromBuild ? ' (by day, v1 has no build)' : ''}; pass ${v.passing}/${v.matched} ${pct(v.passRate)}, worsened ${v.worsened}/${v.matched} ${pct(v.worsenedRate)}; crossed 15% after the first pass ${v.crossed15.afterFirstPass}, on it ${v.crossed15.onFirstPass}; invalid ${v.invalid}, unreadable passes ${v.crossed15.unreadable}`);
    for (const reason of v.reasons) out.push(`    - ${reason}`);
  }
  const i = r.input.events;
  out.push('', `input: ${i.lines} v2 lines, ${i.accepted} valid, ${i.invalidJson + i.invalidEvent} invalid, ${i.duplicates} repeated, ${i.notSelected} in neither cohort`);
  return `${out.join('\n')}\n`;
}

/* ---------------------------------- CLI ---------------------------------- */

const DEFAULT_INPUT = 'data/telemetry/events-v2.jsonl';
const DEFAULT_SESSIONS = 'data/telemetry/sessions.jsonl';

function usage() {
  return `Usage: node ops/calib-telemetry/compare-builds.mjs [options]

Compares two cohorts of telemetry. Each side needs a build, a day range or both.
Input files are never changed. The output is private: do not commit it.

Cohorts (the same flags exist as --after-app, --after-from, --after-to):
  --before-app BUILD[,BUILD]   app build, YYYYMMDD
  --before-from YYYY-MM-DD     first received day (UTC), included
  --before-to YYYY-MM-DD       last received day (UTC), included

Options:
  --input PATH            v2 events (default: ${DEFAULT_INPUT})
  --sessions PATH         v1 sessions, for the rollback rules (default: ${DEFAULT_SESSIONS})
  --no-sessions           skip the v1 rollback rules
  --json                  print JSON instead of the table
  --output PATH           also write the JSON atomically (mode 0600)
  --minimum-cohort COUNT  fewest visits that get a rate (default: ${DEFAULT_COMPARE_CONFIG.minimumCohortSize})
  --resamples COUNT       bootstrap resamples, 200 or more (default: ${DEFAULT_COMPARE_CONFIG.resamples})
  --seed NUMBER           bootstrap seed (default: ${DEFAULT_COMPARE_CONFIG.seed})
  --help                  show this help
`;
}

export function parseArgs(argv) {
  const o = { inputPath: DEFAULT_INPUT, sessionsPath: DEFAULT_SESSIONS, before: {}, after: {} };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${flag} requires a value`);
      return v;
    };
    const integer = min => {
      const v = Number(value());
      if (!Number.isSafeInteger(v) || v < min) throw new Error(`${flag} must be an integer, ${min} or more`);
      return v;
    };
    const side = /^--(before|after)-(app|from|to)$/.exec(flag);
    if (side) {
      const [, which, field] = side;
      if (field === 'app') {
        o[which].apps = value().split(',').map(Number);
        if (!o[which].apps.every(a => Number.isInteger(a) && a >= 20260901 && a <= 20991231)) throw new Error(`${flag} must be a build like 20261219`);
      } else o[which][field] = value();
    } else if (flag === '--input') o.inputPath = value();
    else if (flag === '--sessions') o.sessionsPath = value();
    else if (flag === '--no-sessions') o.sessionsPath = null;
    else if (flag === '--output') o.outputPath = value();
    else if (flag === '--json') o.json = true;
    else if (flag === '--minimum-cohort') o.minimumCohortSize = integer(1);
    else if (flag === '--resamples') o.resamples = integer(200);
    else if (flag === '--seed') o.seed = integer(0);
    else if (flag === '--help') o.help = true;
    else throw new Error(`Unknown option ${flag}`);
  }
  return o;
}

export async function runCli(argv = process.argv.slice(2)) {
  const { help, json, inputPath, sessionsPath, outputPath, ...options } = parseArgs(argv);
  if (help) { process.stdout.write(usage()); return; }
  if (outputPath) for (const p of [inputPath, sessionsPath].filter(Boolean)) await assertDistinctInputOutput(p, outputPath);
  const report = compareCohorts({
    ...options,
    eventsText: await fs.readFile(inputPath, 'utf8'),
    sessionsText: sessionsPath ? await fs.readFile(sessionsPath, 'utf8') : null,
  });
  if (outputPath) await writeReportAtomic(outputPath, report);
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatComparison(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  runCli().catch(error => {
    process.stderr.write(`compare-builds: ${error.message}\n`);
    process.exitCode = 1;
  });
}
