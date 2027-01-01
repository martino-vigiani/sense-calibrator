import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodePart } from '../trace-part.mjs';
import { dayRecord, encodeContainer, encodePayload, rng, synthReport, synthTrace } from '../trace-synth.mjs';
import { assertPrivateOutput, exportTraces, indexTraces, listDays, lossCheck, outcomeOf, readEvents, readRange, readTrace, scanDay, summarize } from '../traces-reader.mjs';

// Solo tracce sintetiche, scritte dal codificatore di trace-synth.mjs, che
// nasce dalla specifica e non da quello della pagina.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fixtures = JSON.parse(fs.readFileSync(path.join(HERE, '../contract/events-v2.fixtures.json'), 'utf8'));
const base = type => fixtures.valid.find(f => f.event.type === type).event;
const ev = (type, sid, seq, outcome = base(type).outcome) => ({ ...base(type), sid, seq, outcome, app: 20270110 });

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sense-traces-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const write = (dir, day, parts) => fs.writeFileSync(path.join(dir, `${day}.sctp`), Buffer.concat(parts.map(p => (p.raw ? p.raw : dayRecord(p)))));
const index = dir => indexTraces(listDays(dir));
const NEXT = { lastDay: '2027-01-11' }; // il giorno dopo è arrivato: il 10 si può giudicare

test('the examples of the specification, byte for byte', () => {
  const payload = encodePayload({ reports: [[10, 20], [11, 19], [11, 21]], rowLen: 2, times: [0, 4000, 8000], delays: [0, 0, 0] });
  assert.equal(payload.subarray(0, 18).toString('hex'), '0a010014ff02' + '00a0a0000f0f000000000000');
  const fx = JSON.parse(fs.readFileSync(path.join(HERE, '../contract/traces-v1.fixtures.json'), 'utf8')).valid;
  for (const f of fx.filter(x => x.decoded && x.decoded.rows)) {
    const d = decodePart(Buffer.from(f.base64, 'base64'));
    const again = encodePayload({
      reports: f.decoded.rows.map(r => Buffer.from(r, 'hex')), rowLen: f.header.rowLen, times: f.decoded.times, delays: f.decoded.delays,
      markers: d.markers, irregular: d.irregular,
    });
    assert.ok(again.equals(d.payload), f.name); // due codificatori indipendenti, stesso payload
  }
});

test('decoding returns exactly what was encoded, across parts', t => {
  const dir = tmp(t);
  const irregular = [{ i: 5, t: 20_000, id: 0x31, bytes: new Uint8Array([1, 2, 3]) }, { i: 12_400, t: 9, id: 1, bytes: new Uint8Array(0) }];
  const { parts, truth } = synthTrace({ total: 24_500, rowLen: 9, ordinal0: 777, irregular, seed: 9 });
  assert.equal(parts.length, 3);
  // parti fuori ordine e su due giorni (mezzanotte UTC in mezzo)
  write(dir, '2027-01-10', [parts[1], parts[0]]);
  write(dir, '2027-01-11', [parts[2]]);
  const { traces, input } = index(dir);
  assert.equal(traces.length, 1);
  assert.deepEqual(traces[0].missingParts, []);
  assert.equal(input.records, 3);
  const d = readTrace(traces[0]);
  assert.ok(d.rows.equals(Buffer.concat(truth.reports.map(r => Buffer.from(r)))));
  assert.deepEqual([...d.times], truth.times);
  assert.deepEqual([...d.delays], truth.delays);
  assert.deepEqual([d.ordinals[0], d.ordinals.at(-1)], [777, 777 + 24_499]);
  assert.deepEqual(d.markers.map(m => m.code), [1, 2]);
  assert.deepEqual(d.irregular.map(x => x.bytes), ['010203', '']);
});

test('torn and damaged records are skipped, the ones after are kept', t => {
  const dir = tmp(t);
  const [a, b, c] = [0, 1, 2].map(trace => synthTrace({ trace, ordinal0: trace * 1000 }).parts[0]);
  const flipped = Buffer.from(b);
  flipped[flipped.length - 20] ^= 1; // lunghezza giusta, contenuto rovinato
  write(dir, '2027-01-10', [a, { raw: Buffer.alloc(301, 'SCRT') }, flipped, c, { raw: dayRecord(b).subarray(0, -1) }]);
  const { input, traces } = index(dir);
  assert.deepEqual(traces.map(x => x.trace), [0, 2]);
  assert.deepEqual([input.records, input.damaged, input.invalid], [3, 2, 1]);
  assert.equal(input.damagedBytes, 301 + 4 + b.length - 1);
  for (let cut = 0; cut < 40; cut++) assert.equal(scanDay(dayRecord(a).subarray(0, cut)).records.length, 0);
});

test('random damage never throws and never invents a trace', t => {
  const dir = tmp(t);
  const r = rng(5);
  const good = Buffer.concat([0, 1, 2, 3].map(trace => dayRecord(synthTrace({ trace, ordinal0: trace * 100 }).parts[0])));
  for (let n = 0; n < 150; n++) {
    const b = Buffer.from(good);
    for (let k = 0; k < 1 + n % 4; k++) b[Math.floor(r() * b.length)] = Math.floor(r() * 256);
    write(dir, '2027-01-10', [{ raw: b.subarray(0, n % 3 ? b.length : Math.floor(r() * b.length)) }]);
    const { traces } = index(dir);
    assert.ok(traces.length <= 4);
    for (const x of traces) assert.equal(readTrace(x).reports, 40);
  }
});

test('repeated parts count once, conflicting ones keep the first, missing ones are reported', t => {
  const dir = tmp(t);
  const { parts } = synthTrace({ total: 24_500, rowLen: 2 });
  const stored = synthTrace({ total: 24_500, rowLen: 2, method: 0 }).parts[0]; // stesso contenuto, non compresso
  const other = synthTrace({ total: 24_500, rowLen: 2, seed: 2 }).parts[2];
  write(dir, '2027-01-10', [parts[0], parts[0], stored, parts[2], other]);
  const { input, traces } = index(dir);
  assert.deepEqual([input.repeatedParts, input.conflictingParts], [2, 1]);
  assert.deepEqual(traces[0].missingParts, [1]);
  assert.equal(readTrace(traces[0]).reports, 12_500);
  const { total } = summarize({ input, traces });
  assert.deepEqual([total.incompleteTraces, total.missingParts, total.traces], [1, 1, 1]);
});

test('reports shared by two close runs are counted once and marked in the later one', t => {
  const dir = tmp(t);
  const a = synthTrace({ trace: 0, ordinal0: 0, total: 100 });
  const b = synthTrace({ trace: 1, ordinal0: 70, total: 100 });
  const c = synthTrace({ trace: 2, ordinal0: 60, total: 50 }); // dentro l'unione delle prime due
  const elsewhere = synthTrace({ sid: 'ffff0000', ordinal0: 0, total: 100 }); // altra visita: niente in comune
  write(dir, '2027-01-10', [b, c, a, elsewhere].map(x => x.parts[0]));
  const { input, traces } = index(dir);
  assert.deepEqual(traces.map(x => x.sharedReports), [0, 30, 50, 0]);
  const later = readTrace(traces[1]);
  assert.deepEqual([...later.shared], Array.from({ length: 100 }, (_, k) => (k < 30 ? 1 : 0)));
  assert.ok(later.rows.subarray(0, 63).equals(Buffer.from(synthReport(70, 63))));
  const { total } = summarize({ input, traces });
  assert.equal(total.reports - total.sharedReports, 170 + 100);
});

test('the summary groups by kind and outcome', t => {
  const dir = tmp(t);
  const sid = '0000000a';
  write(dir, '2027-01-10', [
    synthTrace({ sid, trace: 0, event: ev('quick', sid, 1, 'centered') }).parts[0],
    synthTrace({ sid, trace: 1, ordinal0: 50, kind: 'guided', header: { notStarted: 'noisy' } }).parts[0],
    synthTrace({ sid, trace: 3, ordinal0: 90, kind: 'range', header: { end: 'hidden' } }).parts[0],
  ]);
  const s = summarize(index(dir));
  assert.deepEqual(Object.fromEntries(Object.entries(s.kinds).map(([k, v]) => [k, Object.keys(v)])),
    { quick: ['centered'], guided: ['not-started:noisy'], range: ['no-event'] });
  assert.equal(s.total.traceNumberGaps, 1);
  assert.deepEqual(s.end, { complete: 2, hidden: 1 });
});

// --- controllo 20 ---

function cohort(dir, { visits, loseSuccess, loseFailure }) {
  const parts = [];
  const lines = [];
  for (let v = 0; v < visits; v++) {
    const sid = (0x1000 + v).toString(16).padStart(8, '0');
    ['centered', 'unstable'].forEach((outcome, k) => {
      const event = ev('quick', sid, k + 1, outcome);
      lines.push(JSON.stringify({ ...event, receivedDay: '2027-01-10' }));
      const lost = k ? v % 100 < loseFailure : v % 100 < loseSuccess;
      if (!lost) parts.push(synthTrace({ sid, trace: k, ordinal0: k * 100, total: 3, rowLen: 2, event }).parts[0]);
    });
  }
  write(dir, '2027-01-10', parts);
  return lines;
}

test('check 20: says so when failed runs lose clearly more traces', t => {
  const dir = tmp(t);
  const lines = cohort(dir, { visits: 200, loseSuccess: 5, loseFailure: 30 });
  lines.push(lines[0], '{broken', JSON.stringify({ ...ev('quick', 'aaaaaaaa', 1), app: 20270101, receivedDay: '2027-01-10' })); // ripetuto, rotto, pagina vecchia
  const events = readEvents(lines.join('\n'));
  assert.equal(events.invalid, 1);
  const loss = lossCheck(index(dir).traces, events, NEXT);
  assert.equal(loss.runs, 400);
  assert.deepEqual(loss.byOutcome.quick.unstable, { runs: 200, complete: 140, incomplete: 0, missing: 60, pending: 0 });
  assert.ok(Math.abs(loss.difference - 0.25) < 1e-9);
  assert.ok(loss.interval95[0] > 0.15 && loss.interval95[1] < 0.35, String(loss.interval95));
  assert.equal(loss.verdict, 'failed-runs-lose-more');
});

test('check 20: equal losses, too few runs, incomplete traces', t => {
  const dir = tmp(t);
  let events = readEvents(cohort(dir, { visits: 400, loseSuccess: 10, loseFailure: 10 }).join('\n'));
  assert.equal(lossCheck(index(dir).traces, events, NEXT).verdict, 'no-clear-difference');
  events = readEvents(cohort(dir, { visits: 20, loseSuccess: 0, loseFailure: 20 }).join('\n'));
  const few = lossCheck(index(dir).traces, events, NEXT);
  assert.equal(few.verdict, 'not-enough-data');
  assert.equal(few.difference, null);
  const event = ev('quick', '0000beef', 1, 'centered');
  write(dir, '2027-01-10', [synthTrace({ sid: event.sid, event, total: 12_001, rowLen: 1 }).parts[0]]);
  events = readEvents(JSON.stringify({ ...event, receivedDay: '2027-01-10' }));
  assert.deepEqual(lossCheck(index(dir).traces, events, NEXT).byOutcome.quick.centered, { runs: 1, complete: 0, incomplete: 1, missing: 0, pending: 0 });
  assert.equal(lossCheck([], events).runs, 0);
});

test('check 20: no loss at all is not proof of no difference', () => {
  const made = (visits, runsPerVisit, lostF) => {
    const events = new Map();
    const traces = [];
    for (let v = 0; v < 2 * visits; v++) {
      const failed = v >= visits;
      const sid = v.toString(16).padStart(8, '0');
      for (let seq = 1; seq <= runsPerVisit; seq++) {
        const event = ev('quick', sid, seq, failed ? 'stalled' : 'centered');
        events.set(`${sid}/${seq}`, { event, day: '2027-01-10' });
        if (!(failed && v - visits < lostF)) traces.push({ sid, day: '2027-01-10', event, missingParts: [], header: { app: 20270110 } });
      }
    }
    return lossCheck(traces, { events }, NEXT);
  };
  const none = made(30, 1, 0);
  assert.equal(none.verdict, 'difference-not-excluded');
  assert.ok(none.interval95[1] > 0.1 && none.interval95[0] < -0.1, String(none.interval95));
  assert.equal(made(400, 1, 0).verdict, 'no-clear-difference');
  // Le corse di una visita non sono prove indipendenti: 10 per visita danno lo
  // stesso intervallo di una, non uno più stretto.
  const [one, ten] = [made(30, 1, 4), made(30, 10, 4)];
  assert.equal(ten.runs, 600);
  one.interval95.forEach((x, k) => assert.ok(Math.abs(x - ten.interval95[k]) < 1e-9));
  assert.equal(ten.verdict, 'difference-not-excluded');
  assert.equal(made(30, 1, 12).verdict, 'failed-runs-lose-more');
});

test('check 20: a trace that arrives after midnight is not lost, and the last day is pending', t => {
  const dir = tmp(t);
  const late = ev('quick', '0000beef', 1, 'centered');
  const today = ev('quick', '0000cafe', 1, 'centered');
  const big = synthTrace({ sid: '0000f00d', total: 12_001, rowLen: 1 }).parts; // a cavallo della mezzanotte
  write(dir, '2027-01-10', [synthTrace({ sid: 'aaaaaaaa' }).parts[0], big[0]]);
  write(dir, '2027-01-11', [big[1], synthTrace({ sid: late.sid, event: late }).parts[0]]);
  const events = readEvents([[late, '2027-01-10'], [today, '2027-01-11']].map(([e, receivedDay]) => JSON.stringify({ ...e, receivedDay })).join('\n'));
  const until = readRange(dir, { until: '2027-01-10' });
  assert.deepEqual(until.traces.map(x => [x.sid, x.missingParts.length]), [['0000f00d', 0], ['aaaaaaaa', 0]]);
  let loss = lossCheck(until.all, events, { until: '2027-01-10', lastDay: until.lastDay });
  assert.deepEqual(loss.byOutcome.quick.centered, { runs: 1, complete: 1, incomplete: 0, missing: 0, pending: 0 });
  const since = readRange(dir, { since: '2027-01-11' });
  assert.deepEqual(since.traces.map(x => x.sid), ['0000beef'], 'a trace started the day before is not a broken one of today');
  const all = readRange(dir);
  loss = lossCheck(all.all, events, { lastDay: all.lastDay });
  assert.deepEqual([loss.runs, loss.pending], [1, 1]);
  assert.deepEqual(loss.byOutcome.quick.centered, { runs: 1, complete: 1, incomplete: 0, missing: 0, pending: 1 });
  // Dalla riga di comando, lo stesso.
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ ...late, receivedDay: '2027-01-10' })}\n`);
  const r = spawnSync(process.execPath, [path.join(HERE, '../traces-report-cli.mjs'), '--input', dir, '--events', file, '--until', '2027-01-10', '--json'], { encoding: 'utf8' });
  const out = JSON.parse(r.stdout);
  assert.equal(out.loss.byOutcome.quick.centered.missing, 0);
  assert.equal(out.summary.total.incompleteTraces, 0);
});

test('export: readable files, private modes, never into a repository outside data/', t => {
  const dir = tmp(t);
  const out = path.join(dir, 'out');
  const { parts, truth } = synthTrace({ total: 50, rowLen: 7, irregular: [{ i: 1, t: 2, id: 9, bytes: new Uint8Array([255]) }] });
  write(dir, '2027-01-10', parts);
  const { traces } = index(dir);
  exportTraces(traces, out);
  assert.deepEqual(fs.readdirSync(out).sort(), ['000000.npy', 'index.jsonl']);
  assert.equal(fs.statSync(out).mode & 0o777, 0o700);
  for (const f of fs.readdirSync(out)) assert.equal(fs.statSync(path.join(out, f)).mode & 0o777, 0o600);
  const npy = fs.readFileSync(path.join(out, '000000.npy'));
  const start = 10 + npy.readUInt16LE(8);
  assert.equal(start % 64, 0);
  assert.equal(npy.length, start + 50 * (13 + 7));
  assert.equal(npy.readInt32LE(start + 20), truth.times[1]);
  const row = JSON.parse(fs.readFileSync(path.join(out, 'index.jsonl'), 'utf8'));
  assert.equal(row.outcome, outcomeOf(traces[0]));
  assert.deepEqual(row.irregular, [{ i: 1, t: 2, id: 9, bytes: 'ff' }]);
  assert.throws(() => exportTraces(traces, out), /not empty/);

  // Con numpy, se c'è: lo legge davvero Python.
  const py = spawnSync('python3', ['-c', 'import sys,numpy as n; a=n.load(sys.argv[1]); print(a["t_us"][1], a["report"].shape, int(a["report"].sum()))', path.join(out, '000000.npy')], { encoding: 'utf8' });
  if (py.status === 0) assert.equal(py.stdout.trim(), `${truth.times[1]} (50, 7) ${truth.reports.reduce((n, r) => n + r.reduce((x, y) => x + y, 0), 0)}`);
  else t.diagnostic('numpy not available: the .npy was checked byte by byte only');

  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  for (const bad of ['', 'out', 'database/x', 'data']) assert.throws(() => assertPrivateOutput(path.join(repo, bad)), /under data/, bad);
  assertPrivateOutput(path.join(repo, 'data', 'export'));
});

test('command line: counts only, and a clear message without an events file', t => {
  const dir = tmp(t);
  const lines = cohort(dir, { visits: 3, loseSuccess: 0, loseFailure: 1 });
  const events = path.join(dir, 'events.jsonl');
  fs.writeFileSync(events, lines.join('\n'));
  const cli = (...args) => spawnSync(process.execPath, [path.join(HERE, '../traces-report-cli.mjs'), '--input', dir, ...args], { encoding: 'utf8' });
  let r = cli('--events', events);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /5 traces from 3 visits/);
  assert.match(r.stdout, /Too few runs/);
  assert.match(r.stdout, /pending: 6 runs/);
  assert.doesNotMatch(r.stdout, /00001000/, 'no visit code');
  r = cli('--events', path.join(dir, 'none'));
  assert.match(r.stdout, /events were not compared/);
  assert.equal(JSON.parse(cli('--events', events, '--json').stdout).loss.pending, 6);
  assert.notEqual(cli('--since', 'x').status, 0);
  assert.notEqual(cli('--nope').status, 0);
});

test('an encoder mistake is refused by the decoder, not silently accepted', () => {
  const { parts: [part] } = synthTrace();
  const H = part.readUInt16LE(6);
  const header = JSON.parse(part.subarray(20, 20 + H));
  assert.throws(() => decodePart(encodeContainer({ ...header, markers: 1 }, Buffer.alloc(40 * 71 + 32))), /left over/);
});
