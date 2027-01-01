// Registratore, codificatore e coda delle tracce grezze, senza pagina
// (docs/raw-traces.md, controlli 5, 6, 10 e 14 e i limiti della sezione 8).
import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 as zlibCrc32 } from 'node:zlib';

import { crc32, encodePart, planTrace } from '../js/trace/encode.js';
import { TRACE_LIMITS } from '../js/trace/format.js';
import { MARK } from '../js/trace/marks.js';
import { createTraceRecorder } from '../js/trace/recorder.js';
import { createTraceQueue } from '../js/trace/upload.js';
import { decodePart } from '../ops/calib-telemetry/trace-part.mjs';
import { rng } from '../ops/sim/fake-dualsense.mjs';
import { VClock } from '../ops/sim/vclock.mjs';

const CONTEXT = { scope: 6, sid: '0123abcd', app: 20270102, skipped: 0 };
const START = { kind: 'guided', board: 'BDM-040', fw: 7 };

// Un registratore acceso e una sorgente di report casuali.
function rig({ seed = 1, rowLen = 63, limits, bytes } = {}) {
  const r = rng(seed);
  const closed = [];
  const rec = createTraceRecorder({ onClosed: trace => closed.push(trace), limits });
  rec.setOn(true);
  const sent = [];
  const send = (at, { id = 1, len = rowLen, handled = at + 0.25 } = {}) => {
    const row = bytes?.(sent.length, len) ?? Uint8Array.from({ length: len }, () => Math.floor(r() * 256));
    rec.report(id, new DataView(row.buffer), at, handled);
    const report = { id, row: Buffer.from(row), at, handled };
    sent.push(report);
    return report;
  };
  return { rec, closed, sent, send };
}
async function decodeAll(trace, options) {
  const plan = planTrace(trace);
  const parts = [];
  for (let part = 0; part < plan.parts; part++) parts.push(decodePart(await encodePart(trace, plan, part, CONTEXT, options)));
  return parts;
}
const rowsOf = parts => Buffer.concat(parts.map(p => p.rows));

test('crc32 matches zlib, whole and in pieces', () => {
  const bytes = Uint8Array.from({ length: 1000 }, (_, k) => (k * 37) & 0xff);
  assert.equal(crc32(bytes), zlibCrc32(bytes));
  assert.equal(crc32(bytes.subarray(300), crc32(bytes.subarray(0, 300))), zlibCrc32(bytes));
  assert.equal(crc32(new Uint8Array(0)), 0);
});

for (const [rowLen, total] of [[4, 1], [63, 700], [64, 1500], [63, 12_000], [63, 12_001]]) {
  test(`round trip: ${total} random reports of ${rowLen} bytes come back bit for bit`, async () => {
    const { rec, closed, sent, send } = rig({ seed: total, rowLen });
    const trace = rec.begin(START, 999);
    for (let k = 0; k < total; k++) {
      // Tempi uguali e all'indietro, come può darli un browser.
      send(1000 + k * 4 + (k % 7 === 3 ? -5 : k % 11 === 5 ? -4 : 0), { handled: 1001 + k * 4 });
      if (k % 400 === 0) rec.mark(MARK.Q_HOLD, 3, 65_535, 0xfffffffe, 1001 + k * 4);
    }
    rec.endRun(trace, 1000 + total * 4);
    rec.disconnect(1001 + total * 4);
    assert.deepEqual(closed, [trace]);
    const parts = await decodeAll(trace, { CompressionStream });
    assert.equal(parts.length, Math.ceil(total / 12_000));
    assert.ok(rowsOf(parts).equals(Buffer.concat(sent.map(s => s.row))));
    const zero = sent[0].at;
    assert.deepEqual(parts.flatMap(p => [...p.times]), sent.map(s => Math.round((s.at - zero) * 1000)));
    assert.deepEqual(parts.flatMap(p => [...p.delays]), sent.map(s => Math.round((s.handled - s.at) * 1000)));
    const marks = parts.flatMap(p => p.markers);
    assert.deepEqual(marks.map(m => m.code).slice(0, 2), [MARK.RUN_START, MARK.Q_HOLD]);
    assert.deepEqual(marks.at(-1), { i: total, t: Math.round((1001 + total * 4 - zero) * 1000), code: MARK.DISCONNECT, a: 0, b: 0, v: 0 });
    assert.deepEqual([marks[1].a, marks[1].b, marks[1].v], [3, 65_535, 0xfffffffe]);
    for (const [k, p] of parts.entries()) assert.equal(p.header.ordinal0, k * 12_000);
  });
}

test('a trace with no report at all is one valid part with its markers', async () => {
  const { rec, closed } = rig();
  const trace = rec.begin(START, 500);
  rec.endRun(trace, 600);
  assert.equal(rec.tailAlive(trace, 700), true);
  assert.equal(rec.tailAlive(trace, 12_700), false, 'the page timer closes a silent tail');
  const [part] = await decodeAll(closed[0]);
  assert.deepEqual([part.header.reports, part.header.rowLen, part.header.end], [0, 1, 'no-reports']);
  assert.deepEqual(part.markers.map(m => [m.code, m.i, m.t]), [[MARK.RUN_START, 0, 0], [MARK.RUN_END, 0, 100_000]]);
});

test('unusable event times fall back to the handler and are counted', async () => {
  const { rec, send } = rig();
  const trace = rec.begin(START, 1000);
  rec.report(1, new DataView(new ArrayBuffer(63)), undefined, 1000);
  send(1_700_000_000_000, { handled: 1004 });
  send(1008);
  rec.disconnect(1010);
  const [part] = await decodeAll(trace);
  assert.equal(part.header.badTimes, 2);
  assert.deepEqual([...part.times], [0, 4000, 8000]);
  assert.deepEqual([...part.delays], [0, 0, 250]);
});

test('irregular reports keep their bytes and place, up to the limits, and do not shift ordinals', async () => {
  const { rec, send } = rig();
  const trace = rec.begin(START, 1000);
  send(1000);
  const other = send(1001, { id: 0x31, len: 77 });
  const short = send(1002, { len: 10 });
  send(1003, { id: 2, len: 129 });
  send(1004);
  for (let k = 0; k < 40; k++) send(1005, { id: 9, len: 128 });
  rec.disconnect(1010);
  const [part] = await decodeAll(trace);
  assert.equal(part.header.reports, 2);
  assert.equal(part.irregular.length, 32);
  assert.equal(part.header.irregularDropped, 11);
  assert.deepEqual(part.irregular.slice(0, 2).map(r => [r.i, r.t, r.id, Buffer.from(r.bytes).toString('hex')]),
    [[1, 1000, 0x31, other.row.toString('hex')], [1, 2000, 1, short.row.toString('hex')]]);
});

test('method 0 and method 1 carry the same payload, and the largest part stays under the body limit', async () => {
  const { rec, send } = rig({ rowLen: 64 });
  const trace = rec.begin({ ...START, kind: 'quick', start: 'recovery' }, 999);
  for (let k = 0; k < 12_000; k++) {
    send(1000 + k * 4);
    if (k < 32) send(1000 + k * 4, { id: 7, len: 128 });
    if (k < 4200) rec.mark(MARK.Q_HOLD, 1, 2, 3, 1000 + k * 4);
  }
  rec.disconnect(60_000);
  const stored = await encodePart(trace, planTrace(trace), 0, CONTEXT);
  const { method, header } = decodePart(stored);
  // 4202 marcatori: RUN_START, i 4200 e DISCONNECT.
  assert.deepEqual([method, header.markers, header.markersDropped, header.irregular], [0, 4096, 106, 32]);
  assert.ok(stored.length < TRACE_LIMITS.partBytes, `${stored.length} bytes`);
  const calm = rig({ bytes: (k, len) => new Uint8Array(len).fill(128) });
  const quiet = calm.rec.begin(START, 999);
  for (let k = 0; k < 2000; k++) calm.send(1000 + k * 4);
  calm.rec.disconnect(9000);
  const [packed] = await decodeAll(quiet, { CompressionStream });
  const [plain] = await decodeAll(quiet);
  assert.deepEqual([packed.method, plain.method], [1, 0]);
  assert.ok(Buffer.from(packed.payload).equals(Buffer.from(plain.payload)));
});

test('a compressor that fails falls back to the stored bytes', async () => {
  const { rec, send } = rig({ bytes: (k, len) => new Uint8Array(len) });
  const trace = rec.begin(START, 999);
  for (let k = 0; k < 50; k++) send(1000 + k * 4);
  rec.disconnect(2000);
  for (const Broken of [class { constructor() { throw new Error('no gzip'); } },
    class { constructor() { const t = new TransformStream({ transform() { throw new Error('broken'); } }); this.readable = t.readable; this.writable = t.writable; } }]) {
    const [part] = await decodeAll(trace, { CompressionStream: Broken });
    assert.equal(part.method, 0);
  }
});

test('the 225,000 report cap stops the reports, not the markers or the result', async () => {
  const { rec, send } = rig({ rowLen: 4 });
  const trace = rec.begin(START, 999);
  for (let k = 0; k < 225_010; k++) send(1000 + k * 4);
  rec.endRun(trace, 902_000);
  rec.disconnect(902_001);
  const plan = planTrace(trace);
  assert.equal(plan.parts, 19);
  const last = decodePart(await encodePart(trace, plan, 18, CONTEXT));
  assert.deepEqual([last.header.reportsTotal, last.header.reports, last.header.capped], [225_000, 9000, true]);
  assert.deepEqual(last.markers.map(m => [m.code, m.i]), [[MARK.RUN_END, 225_000], [MARK.DISCONNECT, 225_000]]);
});

test('pre-roll of 10 s, post-roll of 10 s of report time', async () => {
  const { rec, closed, send } = rig();
  for (let k = 0; k < 5000; k++) send(1000 + k * 4); // 20 s
  const trace = rec.begin(START, 21_000);
  for (let k = 0; k < 250; k++) send(21_000 + k * 4);
  rec.endRun(trace, 22_000);
  for (let k = 0; k < 3000; k++) send(22_000 + k * 4);
  assert.equal(closed[0], trace);
  const [part] = await decodeAll(trace);
  assert.equal(part.header.pre, 2500);
  assert.equal(part.header.reports, 2500 + 250 + 2500);
  assert.equal(part.header.ordinal0, 2500);
  assert.equal(part.header.end, 'complete');
  const start = part.markers.find(m => m.code === MARK.RUN_START);
  assert.deepEqual([start.i, start.t], [2500, 10_000_000]);
});

test('two close runs share reports, and ordinal0 identifies them', async () => {
  const { rec, closed, send } = rig();
  for (let k = 0; k < 1000; k++) send(1000 + k * 4);
  const first = rec.begin(START, 5000);
  for (let k = 1000; k < 1500; k++) send(1000 + k * 4);
  rec.endRun(first, 7000);
  for (let k = 1500; k < 2000; k++) send(1000 + k * 4);
  const second = rec.begin(START, 9000);
  for (let k = 2000; k < 2200; k++) send(1000 + k * 4);
  rec.disconnect(10_000);
  assert.deepEqual(closed.map(t => t.end), ['new-run', 'disconnect']);
  const [a] = await decodeAll(first);
  const [b] = await decodeAll(second);
  assert.deepEqual([a.header.reports, b.header.reports], [2000, 2200]);
  const shared = (b.header.ordinal0 - a.header.ordinal0) * 63;
  const tail = Buffer.from(a.rows.subarray(shared));
  assert.ok(tail.equals(Buffer.from(b.rows.subarray(0, tail.length))), 'the same ordinals are the same reports');
  assert.equal(b.markers.filter(m => m.code === MARK.RUN_START).length, 1);
});

test('a complete Range keeps recording until 10 s after the lap, or 60 s after the end', () => {
  for (const [lapEndsAt, closesAt] of [[20_000, 30_000], [58_000, 62_000], [null, 62_000]]) {
    const { rec, closed, send } = rig();
    const trace = rec.begin({ ...START, kind: 'range' }, 1000);
    send(1000);
    rec.endRun(trace, 2000, { lap: true });
    let at = 2000;
    for (; !closed.length && at < 100_000; at += 4) {
      if (at === lapEndsAt) rec.endLap(at);
      send(at);
    }
    assert.equal(at - 4, closesAt);
  }
});

test('hiding the page empties the ring and ends a tail, while a run goes on', async () => {
  const { rec, closed, send } = rig();
  for (let k = 0; k < 1000; k++) send(1000 + k * 4);
  assert.equal(rec.ringReports, 1000);
  rec.setHidden(true, 5000);
  assert.equal(rec.ringReports, 0);
  for (let k = 1000; k < 1100; k++) send(1000 + k * 4);
  assert.equal(rec.ringReports, 0, 'and it stays empty');
  rec.setHidden(false, 5400);
  const trace = rec.begin(START, 5400);
  assert.equal(trace.pre, 0);
  for (let k = 1100; k < 1200; k++) send(1000 + k * 4);
  rec.setHidden(true, 5800);
  for (let k = 1200; k < 1300; k++) send(1000 + k * 4);
  rec.endRun(trace, 6200);
  assert.equal(closed[0].end, 'hidden');
  const [part] = await decodeAll(trace);
  assert.equal(part.header.reports, 200);
  assert.ok(part.markers.some(m => m.code === MARK.PAGE_HIDDEN && m.a === 1));
});

test('a run started while the page is hidden still records every report', async () => {
  const { rec, send, sent } = rig();
  rec.setHidden(true, 900);
  const first = rec.begin(START, 1000);
  for (let k = 0; k < 10; k++) send(1000 + k * 4);
  const second = rec.begin(START, 1040);
  for (let k = 10; k < 30; k++) send(1000 + k * 4);
  rec.disconnect(2000);
  assert.ok(rowsOf(await decodeAll(first)).equals(Buffer.concat(sent.slice(0, 10).map(s => s.row))));
  assert.ok(rowsOf(await decodeAll(second)).equals(Buffer.concat(sent.slice(10).map(s => s.row))));
});

test('memory and trace limits drop whole later traces and say how many', () => {
  const few = rig({ limits: { maxTraces: 2 } });
  assert.ok(few.rec.begin(START, 1000) && few.rec.begin(START, 1001));
  assert.equal(few.rec.begin(START, 1002), null);
  assert.equal(few.rec.skipped, 1);
  const { rec, closed, send } = rig({ limits: { memoryBytes: 200_000, startBytes: 100_000 } });
  const trace = rec.begin(START, 1000);
  for (let k = 0; k < 5000; k++) send(1000 + k * 4);
  assert.equal(trace.capped, true, 'an active trace stops at the memory limit');
  assert.ok(rec.heldBytes <= 200_000);
  assert.equal(rec.begin(START, 30_000), null);
  assert.equal(closed.length, 1);
  rec.release(trace);
  assert.equal(rec.heldBytes, 0);
  assert.ok(rec.begin(START, 60_001));
});

test('with the recorder off there is no ring, and switching off discards the open trace', () => {
  const { rec, closed, send } = rig();
  const trace = rec.begin(START, 1000);
  send(1000);
  rec.setOn(false);
  send(1004);
  assert.deepEqual([rec.ringReports, rec.current, trace.state, closed.length], [0, null, 'discarded', 0]);
  assert.equal(rec.begin(START, 1010), null);
});

test('command numbers restart from zero in each trace', async () => {
  const { rec, send } = rig();
  rec.mark(MARK.HID_SEND, 6, 0, 0, 500);
  rec.mark(MARK.HID_REPLY, 6, 0, 0, 501);
  rec.disconnect(502);
  const trace = rec.begin(START, 1000);
  send(1000);
  for (const code of [MARK.HID_SEND, MARK.HID_SENT, MARK.HID_REPLY, MARK.HID_SEND, MARK.HID_FAIL]) rec.mark(code, 1, 0, 0, 1001);
  rec.disconnect(1002);
  const [part] = await decodeAll(trace);
  const commands = [MARK.HID_SEND, MARK.HID_SENT, MARK.HID_REPLY, MARK.HID_FAIL];
  assert.deepEqual(part.markers.filter(m => commands.includes(m.code)).map(m => m.b), [0, 0, 0, 1, 1]);
});

/* ------------------------------ coda ------------------------------ */

function queueRig({ reports = 100, answer = () => 204, params } = {}) {
  const clock = new VClock();
  const state = { consent: 'on', busy: false, released: [], skipped: 0, stops: 0, sent: [] };
  const queue = createTraceQueue({
    consent: () => state.consent, busy: () => state.busy, context: () => CONTEXT,
    send: async (body, signal) => { state.sent.push({ body, at: clock.now(), signal }); return { status: await answer(state.sent.length, signal) }; },
    clock, AbortController, release: t => state.released.push(t), skip: () => { state.skipped += 1; }, onStop: () => { state.stops += 1; }, params,
  });
  const source = rig();
  const make = () => {
    const trace = source.rec.begin(START, 1000);
    for (let k = 0; k < reports; k++) source.send(1000 + k * 4);
    source.rec.endRun(trace, 1000 + reports * 4);
    source.rec.disconnect(1001 + reports * 4);
    return trace;
  };
  return { clock, state, queue, make, wait: ms => clock.run(new Promise(r => clock.setTimeout(r, ms)), Infinity) };
}
const untilAborted = (n, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));

test('one retry after 30 s for network errors and 5xx, none for other refusals', async () => {
  for (const [first, tries, end] of [[500, 2, 'sent'], [503, 2, 'sent'], [408, 2, 'sent'], ['throw', 2, 'sent'], [400, 1, 'failed'], [413, 1, 'failed']]) {
    const q = queueRig({ answer: n => { if (n === 1) { if (first === 'throw') throw new TypeError('Failed to fetch'); return first; } return 204; } });
    q.queue.add(q.make());
    await q.wait(40_000);
    assert.equal(q.state.sent.length, tries, String(first));
    if (tries === 2) assert.ok(q.state.sent[1].at - q.state.sent[0].at >= 30_000);
    assert.equal(q.queue.states()[0].state, end);
  }
  const q = queueRig({ answer: () => 502 });
  q.queue.add(q.make());
  await q.wait(200_000);
  assert.equal(q.state.sent.length, 2);
  assert.equal(q.queue.states()[0].state, 'failed');
  assert.equal(q.state.released.length, 1);
});

test('429, 507, 404 and 410 close the channel for the visit', async () => {
  for (const status of [429, 507, 404, 410]) {
    const q = queueRig({ answer: () => status });
    q.queue.add(q.make());
    q.queue.add(q.make());
    await q.wait(100_000);
    assert.deepEqual([q.state.sent.length, q.state.stops, q.queue.stopped], [1, 1, true], String(status));
    assert.equal(new Set(q.state.released).size, 2);
  }
});

test('turning sharing off between two parts stops the second, and aborts one in flight', async () => {
  const q = queueRig({ reports: 12_001 });
  q.queue.add(q.make());
  await q.wait(1000);
  assert.equal(q.state.sent.length, 2, 'two parts without a revocation');

  const between = queueRig({ reports: 12_001, answer: () => { between.queue.discard(); return 204; } });
  between.queue.add(between.make());
  await between.wait(60_000);
  between.queue.kick(); // riaccesa: ciò che era in coda non torna
  await between.wait(60_000);
  assert.equal(between.state.sent.length, 1);

  const flying = queueRig({ answer: untilAborted });
  flying.queue.add(flying.make());
  await flying.wait(1000);
  flying.queue.discard();
  await flying.wait(60_000);
  assert.equal(flying.state.sent[0].signal.aborted, true);
  assert.equal(flying.state.sent.length, 1, 'no retry after a revocation');
});

test('a request that never ends is aborted after 60 s', async () => {
  const q = queueRig({ answer: untilAborted });
  q.queue.add(q.make());
  await q.wait(59_000);
  assert.equal(q.state.sent[0].signal.aborted, false);
  await q.wait(2_000);
  assert.equal(q.state.sent[0].signal.aborted, true);
});

test('the visit budget drops whole traces', async () => {
  const q = queueRig({ reports: 12_001, params: { visitBytes: 1_000_000 } });
  q.queue.add(q.make());
  await q.wait(1000);
  assert.ok(q.state.sent.reduce((n, s) => n + s.body.byteLength, 0) <= 1_000_000);
  assert.equal(q.state.skipped, 1);
  assert.equal(q.queue.states()[0].state, 'dropped');
});

test('nothing is encoded or sent while a calibration runs, and one that starts pauses the work', async () => {
  const q = queueRig({ reports: 12_001 });
  q.state.busy = true;
  q.queue.add(q.make());
  await q.wait(5000);
  assert.deepEqual([q.state.sent.length, q.queue.states()[0].state], [0, 'waiting']);
  q.state.busy = false;
  await q.wait(1000);
  assert.equal(q.state.sent.length, 2);

  // `busy` si alza a metà codifica: la fetta dopo non parte finché dura.
  const clock = new VClock();
  const source = rig();
  const trace = source.rec.begin(START, 1000);
  for (let k = 0; k < 500; k++) source.send(1000 + k * 4);
  source.rec.disconnect(4000);
  let asked = 0;
  let busy = false;
  const sent = [];
  const queue = createTraceQueue({
    consent: () => 'on', context: () => CONTEXT, clock, AbortController,
    busy: () => { asked += 1; if (asked === 3) { busy = true; clock.setTimeout(() => { busy = false; }, 7000); } return busy; },
    send: async () => { sent.push(clock.now()); return { status: 204 }; }, params: { sliceMs: 0 },
  });
  queue.add(trace);
  await clock.run(new Promise(r => clock.setTimeout(r, 20_000)), Infinity);
  assert.equal(sent.length, 1);
  assert.ok(sent[0] >= 7000, `sent at ${sent[0]}`);
});

test('a consent seen off, even for one read or as an error, discards what was queued for good', async () => {
  const unreadable = () => { throw new Error('storage'); };
  for (const off of [() => 'off', () => null, unreadable]) {
    for (let at = 1; at <= 12; at++) {
      // La n-esima lettura del consenso trova spento: all'aggiunta, a metà
      // codifica, prima dell'invio, fra due parti.
      const clock = new VClock();
      const source = rig();
      const trace = source.rec.begin(START, 1000);
      for (let k = 0; k < 12_001; k++) source.send(1000 + k * 4);
      source.rec.disconnect(60_000);
      let reads = 0;
      let revokedAt = null;
      const sent = [];
      let revoked = 0;
      const queue = createTraceQueue({
        consent: () => { reads += 1; if (reads === at) { revokedAt = sent.length; return off(); } return 'on'; },
        busy: () => false, context: () => CONTEXT, clock, AbortController, params: { sliceMs: 0 },
        send: async () => { sent.push(clock.now()); return { status: 204 }; }, onRevoked: () => { revoked += 1; },
      });
      queue.add(trace);
      await clock.run(new Promise(r => clock.setTimeout(r, 60_000)), Infinity);
      queue.kick();
      await clock.run(new Promise(r => clock.setTimeout(r, 60_000)), Infinity);
      assert.notEqual(revokedAt, null);
      assert.equal(sent.length, revokedAt, `read ${at}`);
      assert.equal(queue.states()[0].state, 'discarded');
      assert.equal(revoked, 1);
    }
  }
});

test('an open notice holds the queue without discarding it', async () => {
  const q = queueRig();
  q.state.consent = 'waiting';
  q.queue.add(q.make());
  q.queue.kick();
  await q.wait(60_000);
  assert.deepEqual([q.state.sent.length, q.queue.states()[0].state], [0, 'waiting']);
  q.state.consent = 'on';
  q.queue.kick();
  await q.wait(1000);
  assert.equal(q.state.sent.length, 1);
});
