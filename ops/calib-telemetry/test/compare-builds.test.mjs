// Confronto fra coorti su eventi sintetici: definizioni, incertezza per visita,
// correzione per la partenza, regole v1, righe non valide contate.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { METRICS, compareCohorts, formatComparison, parseArgs, releaseMix, rollbackCheck } from '../compare-builds.mjs';

const CLI = fileURLToPath(new URL('../compare-builds.mjs', import.meta.url));
const FIXTURES = JSON.parse(fs.readFileSync(new URL('../contract/events-v2.fixtures.json', import.meta.url), 'utf8'));
const base = type => structuredClone(FIXTURES.valid.find(f => f.event.type === type).event);
const OLD = 20261019;
const NEW = 20261219;
const DAY = { [OLD]: '2026-11-10', [NEW]: '2026-12-20' };

const sid = (app, i) => `${app === OLD ? 'a' : 'b'}${i.toString(16).padStart(7, '0')}`;
const line = (e, day = DAY[e.app]) => JSON.stringify({ ...e, receivedDay: day });
const event = (type, app, i, seq, extra = {}) => ({ ...base(type), app, sid: sid(app, i), seq, ...extra });
const quick = (app, i, seq, after, extra = {}) => event('quick', app, i, seq, {
  before: [5, 0.55], after: after === null ? null : [after, 0.55], passes: after === null ? [] : [after], passAxes: after === null ? [] : [null],
  beforeAxes: null, afterAxes: null, ...extra,
});
const blocked = (app, i, seq) => quick(app, i, seq, null, { outcome: 'preflight', committed: false, before: null });
const guided = (app, i, seq, before, after) => event('guided', app, i, seq, {
  outcome: after === null ? 'error' : 'done', committed: after !== null, step: after === null ? 1 : 5,
  before: [before, 0.55], after: after === null ? null : [after, 0.55], beforeAxes: null, afterAxes: null,
});
const compare = (lines, extra = {}) => compareCohorts({
  eventsText: lines.join('\n'), before: { apps: [OLD] }, after: { apps: [NEW] }, resamples: 400, ...extra,
});
const metric = (report, id) => report.metrics.find(m => m.id === id);
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test('thresholds and first and last results follow the lattice', () => {
  const lines = [0.55, 1.19, 1.2, 1.24, 1.25, 1.26, 14.99, 15].map((v, i) => line(quick(OLD, i, 0, v)));
  // Una visita che migliora: seq al contrario nel file.
  lines.push(line(quick(OLD, 20, 3, 0.55)), line(quick(OLD, 20, 1, 20)));
  lines.push(line(quick(OLD, 21, 0, 0.55, { after: null }))); // applicata, non misurata
  lines.push(line(quick(NEW, 0, 0, 0.55)));
  const r = compare(lines);
  const at = id => { const { k, n } = metric(r, id).before; return [k, n]; };
  assert.deepEqual(at('quick.centered'), [3, 10]);
  assert.deepEqual(at('quick.withinOneStep'), [6, 10]);
  assert.deepEqual(at('quick.severe'), [2, 10]);
  assert.deepEqual(at('visit.quickFirstWithin'), [5, 9]);
  assert.deepEqual(at('visit.quickLastWithin'), [6, 9]);
  assert.deepEqual(at('visit.quickAnySevere'), [2, 9]);
  assert.deepEqual(at('visit.quickLastSevere'), [1, 9]);
  assert.equal(r.cohorts.before.unmeasured.quick, 1);
});

test('preflight counts a Quick applied later, not one applied before', () => {
  const r = compare([
    blocked(OLD, 1, 0), quick(OLD, 1, 1, 0.55),
    quick(OLD, 2, 0, 0.55), blocked(OLD, 2, 1),
    blocked(OLD, 3, 0), blocked(OLD, 3, 1),
    quick(NEW, 1, 0, 0.55),
  ].map(e => line(e)));
  const then = metric(r, 'visit.preflightThenQuick').before;
  assert.deepEqual([then.k, then.n], [1, 3]);
  const runs = metric(r, 'quick.preflight').before;
  assert.deepEqual([runs.k, runs.n], [4, 6]);
  assert.equal(r.cohorts.before.concentration.preflight.top1, 2);
});

test('Guided by start zone and step, Range errors and saving', () => {
  const rangeEvent = (i, extra) => event('range', OLD, i, 0, extra);
  const r = compare([
    guided(OLD, 1, 0, 30, null), guided(OLD, 1, 1, 30, 1.24), guided(OLD, 2, 0, 5, 3), guided(OLD, 3, 0, 15, null),
    rangeEvent(4, { outcome: 'error', committed: false, durS: 0 }), rangeEvent(5, { outcome: 'error', committed: false, durS: 9 }),
    rangeEvent(6, { outcome: 'error', committed: true, durS: 9 }),
    quick(OLD, 7, 0, 0.55), // nessun save: ignoto, non perso
    quick(NEW, 1, 0, 0.55),
  ].map(e => line(e)));
  const c = r.cohorts.before;
  assert.deepEqual(c.guidedByZone['guided-only'], { started: 3, applied: 1, measured: 1, withinOneStep: 1 });
  assert.deepEqual(c.guidedByZone.marked, { started: 1, applied: 1, measured: 1, withinOneStep: 0 });
  assert.deepEqual(c.guidedByStep[1], { started: 2, applied: 0, measured: 0, withinOneStep: 0 });
  const below = metric(r, 'guided.startedBelow15').before;
  assert.deepEqual([below.k, below.n], [1, 4]);
  assert.deepEqual(c.rangeErrors, { 'end-failed-after-send': 1, interrupted: 1, 'start-not-accepted': 1 });
  assert.equal(c.saveOutcomes.unknown, 4);
});

test('the interval respects repeated runs in a visit', () => {
  // Stesse 80 passate per lato, metà buone: sparse su 80 visite o ammassate in 16.
  const spread = range(80, i => line(quick(OLD, i, 0, i % 2 ? 0.55 : 5)));
  const clumped = range(80, i => line(quick(NEW, Math.floor(i / 5), i % 5, Math.floor(i / 5) % 2 ? 0.55 : 5)));
  const m = metric(compare([...spread, ...clumped]), 'quick.centered');
  const width = e => e.interval[1] - e.interval[0];
  assert.equal(m.before.rate, 0.5);
  assert.equal(m.after.rate, 0.5);
  assert.equal(m.after.method, 'bootstrap-visits');
  assert.ok(width(m.after) > width(m.before) * 1.6, `${width(m.after)} against ${width(m.before)}`);
  assert.ok(m.difference.interval[0] < 0 && m.difference.interval[1] > 0);
});

test('no failures is not proof of none: a rare event keeps a real interval', () => {
  const lines = [...range(40, i => line(quick(OLD, i, 0, 0.55))), ...range(40, i => line(quick(NEW, i, 0, 0.55)))];
  const m = metric(compare(lines), 'quick.severe');
  assert.equal(m.before.method, 'wilson-visits');
  assert.equal(m.before.interval[0], 0);
  assert.ok(m.before.interval[1] > 0.05);
  assert.ok(m.difference.interval[0] < 0 && m.difference.interval[1] > 0);
});

test('a small group shows counts and no rates, counted in visits', () => {
  // Dieci passate, ma di una visita sola.
  const lines = [...range(10, i => line(quick(NEW, 1, i, 0.55))), ...range(10, i => line(quick(OLD, i, 0, 0.55)))];
  const m = metric(compare(lines), 'quick.centered');
  assert.deepEqual(m.after, { k: 10, n: 10, visits: 1, rate: null, interval: null, method: null });
  assert.equal(m.difference, null);
  assert.match(formatComparison(compare(lines)), /10\/10\n/);
});

test('a change of start mix alone leaves no gap between observed and expected', () => {
  // Resa identica per zona: lieve 90%, marcato 50%. Cambia solo il miscuglio.
  const side = (app, mild, marked) => [
    ...range(mild, i => quick(app, i, 0, i % 10 ? 0.55 : 5, { before: [2, 0.55] })),
    ...range(marked, i => quick(app, 1000 + i, 0, i % 2 ? 0.55 : 5, { before: [9, 0.55] })),
  ];
  const r = compare([...side(OLD, 100, 20), ...side(NEW, 20, 100)].map(e => line(e)));
  const m = metric(r, 'quick.centered');
  assert.ok(m.difference.value < -0.2);
  const a = r.adjusted.find(x => x.metric === 'quick.centered');
  assert.equal(a.observed, a.expected);
  assert.ok(a.interval[0] < 0 && a.interval[1] > 0);
  assert.deepEqual(r.startMix.quick.mild, { before: 100, after: 20 });
});

test('a start zone without a reference leaves both sides of the adjustment', () => {
  const r = compare([
    ...range(20, i => quick(OLD, i, 0, i % 2 ? 0.55 : 5, { before: [2, 0.55] })),
    ...range(20, i => quick(NEW, i, 0, i % 2 ? 0.55 : 5, { before: [2, 0.55] })),
    ...range(7, i => quick(NEW, 100 + i, 0, 5, { before: [9, 0.55] })),
  ].map(e => line(e)));
  const a = r.adjusted.find(x => x.metric === 'quick.centered');
  assert.deepEqual([a.n, a.uncovered, a.observed, a.expected], [20, 7, 0.5, 0.5]);
});

test('same input, same output, whatever the order of the lines; no visit id leaves', () => {
  const lines = [...range(30, i => line(quick(OLD, i, 0, i % 3 ? 0.55 : 5))), ...range(30, i => line(quick(NEW, i, 0, i % 4 ? 0.55 : 5)))];
  const a = JSON.stringify(compare(lines));
  assert.equal(JSON.stringify(compare([...lines].reverse())), a);
  assert.notEqual(JSON.stringify(compare(lines, { seed: 7 }).metrics), JSON.stringify(compare(lines).metrics));
  assert.doesNotMatch(a, /"sid"|a000000|b000000/);
});

test('invalid, repeated and unselected lines are counted', () => {
  const q = line(quick(OLD, 1, 0, 0.55));
  const r = compare([
    q, q, line({ ...quick(OLD, 1, 0, 5) }), 'not json', JSON.stringify({ ...JSON.parse(q), serial: 'x' }),
    line({ ...quick(OLD, 2, 0, 0.55), app: 20261013 }, '2026-10-14'), line(quick(NEW, 1, 0, 0.55)),
  ]);
  const i = r.input.events;
  assert.deepEqual([i.lines, i.invalidJson, i.invalidEvent, i.duplicates, i.conflicts, i.notSelected], [7, 1, 1, 1, 1, 1]);
  assert.equal(r.warnings.filter(w => /break the contract|repeated sid/.test(w)).length, 2);
});

test('cohorts by day: overlap is refused, cut visits are flagged, days set the weekly pace', () => {
  const lines = [line(quick(OLD, 1, 0, 0.55), '2026-11-10'), line(quick(OLD, 1, 1, 0.55), '2026-11-11'), line(quick(OLD, 2, 0, 0.55), '2026-11-23')];
  const r = compare(lines, { before: { to: '2026-11-10' }, after: { from: '2026-11-11', to: '2026-12-31' } });
  assert.equal(r.cohorts.before.visitsCutBySelection, 1);
  assert.equal(r.cohorts.after.days.count, 13);
  assert.equal(r.cohorts.after.visitsPerWeek, 1.1);
  assert.deepEqual(r.cohorts.after.visitsByWeek, { '2026-11-09': 1, '2026-11-23': 1 });
  assert.throws(() => compare(lines, { before: { to: '2026-11-11' }, after: { from: '2026-11-11' } }), /overlap/);
  assert.throws(() => compare(lines, { before: {} }), /choose a build/);
  assert.throws(() => compare(lines, { before: { from: '2026-02-30' } }), /real dates/);
});

test('releases under one build number are named', () => {
  const on = (...days) => releaseMix(days.map(receivedDay => ({ app: NEW, receivedDay })));
  assert.deepEqual(on('2026-12-19', '2026-12-20'), []);
  assert.deepEqual(on('2026-12-26', '2026-12-29')[0].releases.map(x => x.day), ['2026-12-25', '2026-12-28']);
  const r = compare([line(quick(OLD, 1, 0, 0.55)), line(quick(NEW, 1, 0, 0.55), '2026-12-20'), line(quick(NEW, 2, 0, 0.55), '2026-12-29')]);
  assert.ok(r.warnings.some(w => /^after: build 20261219 mixes 5 releases/.test(w)));
});

const session = (before, after, passes = [after], extra = {}) => ({
  day: '2026-11-10',
  record: {
    board: 'BDM-030', fw: 17825834, before: { off: [before, 0.555], noise: [0, 0] }, after: { off: [after, 0.555], noise: [0, 0] },
    passes, receivedAt: '2026-11-10T10:00:00.000Z', ...extra,
  },
});
const check = list => rollbackCheck(list.map(s => ({ ...s, line: JSON.stringify(s.record) })), { from: '2026-11-01', to: '2026-11-30' }, 5);
const mix = (pass, fail, worse) => [
  ...range(pass, () => session(5, 0.555)), ...range(fail, () => session(5, 3)), ...range(worse, () => session(5, 9)),
];

test('rollback: the immediate rule needs a crossing after the first pass', () => {
  assert.equal(check([...mix(5, 0, 0), session(5, 30, [30, 30])]).status, 'too-few-runs');
  assert.equal(check([session(20, 30, [5, 30])]).status, 'too-few-runs');
  assert.equal(check([session(5, 30, [6, 30])]).status, 'immediate-rule-met');
  assert.equal(check([session(5, 3, [6, 16, 3])]).status, 'immediate-rule-met');
  assert.equal(check([session(5, 30, [6, 30], { fw: 1234 })]).excludedFirmware, 1);
  assert.equal(check([session(5, 30, [6, 30], { fw: 1234 })]).status, 'too-few-runs');
});

test('rollback: matched cohort and the limits at 150 and 400 runs', () => {
  assert.equal(check(range(10, () => session(1.24, 0.555))).matched, 0);
  assert.equal(check(mix(90, 59, 0)).status, 'too-few-runs'); // 149
  assert.equal(check(mix(99, 51, 0)).status, 'no-rule-met'); // 66% esatto
  assert.equal(check(mix(98, 52, 0)).status, 'revert-rule-met');
  assert.equal(check(mix(138, 0, 12)).status, 'no-rule-met'); // 8% esatto
  assert.equal(check(mix(137, 0, 13)).status, 'revert-rule-met');
  assert.equal(check(mix(281, 119, 0)).status, 'revert-rule-met'); // 70.25%
  assert.equal(check(mix(282, 118, 0)).status, 'no-rule-met'); // 70.5%
  assert.equal(check(mix(374, 0, 26)).status, 'revert-rule-met'); // 6.5%
});

test('the command prints a table or JSON and refuses bad options', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-builds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'events.jsonl');
  const sessions = path.join(dir, 'sessions.jsonl');
  const output = path.join(dir, 'out.json');
  fs.writeFileSync(input, [line(quick(OLD, 1, 0, 0.55)), line(quick(NEW, 1, 0, 0.55))].join('\n'));
  fs.writeFileSync(sessions, `${JSON.stringify(session(5, 0.555).record)}\nnot json\n`);
  const args = ['--input', input, '--sessions', sessions, '--before-app', String(OLD), '--after-app', String(NEW), '--resamples', '200'];
  const run = (...more) => spawnSync(process.execPath, [CLI, ...args, ...more], { encoding: 'utf8' });
  const text = run();
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Quick: measured, below 1\.2%/);
  assert.match(text.stdout, /1 v1 line\(s\) without a readable date/);
  const json = JSON.parse(run('--json', '--output', output).stdout);
  assert.equal(json.metrics.length, METRICS.length);
  assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), json);
  assert.notEqual(run('--output', input).status, 0);
  assert.throws(() => parseArgs(['--before-app', 'x']), /must be a build/);
  assert.throws(() => parseArgs(['--resamples', '10']), /200 or more/);
  assert.throws(() => parseArgs(['--nope']), /Unknown option/);
});
