// Le tracce grezze nella pagina vera, con il DualSense virtuale
// (docs/raw-traces.md, controlli 7, 8, 9, 11, 12, 13, 14 e 18; il controllo 1 è
// in trace-commands.test.js). Risultati del modello, nessun controller vero.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MARK } from '../js/trace/marks.js';
import { decodePart } from '../ops/calib-telemetry/trace-part.mjs';
import { change, corner, CORNERS, decoded, FAR, guided, hangReplies, OFF, quick, rotate, setup, touch, tracesOf, unplug } from './helpers/trace-app.mjs';

/* ------------- 7, 8, 9. cosa c'è in ogni traccia ------------- */

test('a complete Quick: one trace with its event, both frames and the commands', async () => {
  const { h, A } = await setup();
  await quick(h);
  await h.advance(15_000);
  const [trace, ...rest] = tracesOf(h);
  assert.equal(rest.length, 0);
  assert.deepEqual([trace.header.kind, trace.header.end, trace.header.event.type], ['quick', 'complete', 'quick']);
  assert.deepEqual(trace.header.event, h.uploadsV2.find(e => e.type === 'quick'));
  assert.ok(trace.header.pre > 500, `${trace.header.pre} reports before the run`);
  const codes = trace.markers.map(m => m.code);
  const sends = trace.markers.filter(m => m.code === MARK.HID_SEND);
  const replies = trace.markers.filter(m => m.code === MARK.HID_REPLY);
  assert.ok(sends[0].i > 0, 'reports before the first command');
  assert.ok(replies.at(-1).i < trace.header.reportsTotal, 'and after the last reply');
  const calib = A.commandLog.filter(c => ['begin', 'sample', 'end'].includes(c.op)).length;
  assert.ok(sends.length >= calib, `${sends.length} sends, ${calib} calibration commands`);
  // Le parole di stato 0x83 del modello: begin e sample accettati, poi end.
  const words = replies.filter(m => m.a >= 1 && m.a <= 3).map(m => m.v.toString(16));
  assert.deepEqual([...new Set(words)], ['83010101', '83010102']);
  for (const code of [MARK.RUN_START, MARK.Q_BASELINE_END, MARK.Q_HOLD, MARK.Q_VERIFY_END, MARK.COMMITTED, MARK.RUN_END]) assert.ok(codes.includes(code), code.toString(16));
});

// Una traccia sola, con l'etichetta giusta, per ogni uscita.
const EXITS = {
  'Quick already centered': [{ drift: [[0.2, 0.1], [0, 0.1]] }, async ({ h }) => quick(h), t => assert.equal(t.header.event?.outcome ?? t.header.preflight?.reason, 'already-centered')],
  'Quick stopped by a thumb': [{}, async ({ h, A, clock }) => {
    touch(A, { stick: 1, t0: clock.now(), dur: 90_000, at: t => 25 * Math.sin(t / 40) });
    await h.click('btn-quick');
    const go = h.click('btn-quick-go');
    await h.advance(70_000);
    await h.click('btn-quick-cancel');
    await h.run(go);
  }, t => {
    assert.equal(t.header.event.outcome, 'preflight');
    assert.deepEqual(t.header.preflight, { stage: 'settle', reason: 'moving', side: null, offset: null });
  }],
  'Quick poisoned': [{ prepare: d => hangReplies(d, 'sample') }, async ({ h }) => quick(h), t => {
    assert.ok(t.markers.some(m => m.code === MARK.POISONED) && t.markers.some(m => m.code === MARK.HID_FAIL));
    assert.equal(t.header.event.type, 'quick');
  }],
  'Quick unplugged': [{}, async ({ h, A }) => {
    await h.click('btn-quick');
    const go = h.click('btn-quick-go');
    await h.advance(3000);
    unplug(h, A);
    await h.advance(6000);
    await h.run(go);
  }, t => assert.deepEqual([t.header.end, t.header.event.outcome], ['disconnect', 'disconnected'])],
  'Guided unplugged': [{ drift: FAR }, async ({ h, A }) => {
    await h.click('btn-wizard');
    await h.startGuided();
    await corner(h, A, CORNERS[0]);
    await h.run(h.click('btn-wizard-next'));
    unplug(h, A);
  }, t => assert.deepEqual([t.header.end, t.header.event?.type, t.header.event?.outcome], ['disconnect', 'guided', 'disconnected'])],
  'Range unplugged': [{}, async ({ h, A }) => {
    await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
    await h.advance(2000);
    unplug(h, A);
  }, t => assert.deepEqual([t.header.end, t.header.event?.type, t.header.event?.outcome], ['disconnect', 'range', 'error'])],
  'Guided complete': [{ drift: FAR }, async ({ h, A }) => guided(h, A), t => assert.deepEqual([t.header.event.type, t.header.notStarted, t.header.start], ['guided', null, null])],
  'Guided stopped': [{ drift: [[-90, 2], [1, -1]] }, async ({ h }) => {
    // Stick a fondo scala: parte solo con "Try anyway", poi compare Stop.
    await h.click('btn-wizard');
    await h.startGuided();
    await h.run(h.click('btn-wizard-next'));
    h.confirmAnswer = true;
    await h.run(h.click('btn-wizard-cancel'));
    }, t => { assert.equal(t.header.event.type, 'guided'); assert.ok(t.markers.some(m => m.code === MARK.G_STOP)); }],
  'Guided in the Quick zone': [{ drift: [[6, -4], [-3, 3]] }, async ({ h }) => { await h.click('btn-wizard'); await h.toGuidedQuickZone(); }, t => assert.deepEqual([t.header.event, t.header.notStarted], [null, 'quick-zone'])],
  'Guided already centered': [{ drift: [[0.2, 0.1], [0, 0.1]] }, async ({ h }) => { await h.click('btn-wizard'); await h.run(h.click('btn-wizard-next')); }, t => assert.deepEqual([t.header.event, t.header.notStarted], [null, 'already-centered'])],
  'Range finished': [{}, async ({ h, A }) => {
    await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
    await rotate(h, A);
    await h.run(h.click('btn-range-done'));
    await h.advance(60_000);
  }, t => assert.deepEqual([t.header.event.type, t.header.end], ['range', 'complete'])],
  'Range refused': [{ prepare: d => {
    const command = d.command.bind(d);
    d.command = (id, buf) => { command(id, buf); if (id === 0x82 && buf[2] === 2 && buf[0] === 1) d.response = [0x83, 1, 2, 3]; };
  } }, async ({ h }) => { await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start')); }, t => {
    assert.deepEqual([t.header.event.type, t.header.event.outcome, t.header.event.committed], ['range', 'error', false]);
    assert.ok(t.markers.some(m => m.code === MARK.HID_REPLY && m.v === 0x83010203), 'the refusal word');
    assert.ok(t.markers.some(m => m.code === MARK.SESSION_LEFT_OPEN));
  }],
};
for (const [name, [options, act, check]] of Object.entries(EXITS)) {
  test(`one trace with its label: ${name}`, async () => {
    const ctx = await setup(options);
    await act(ctx);
    await ctx.h.advance(40_000);
    // L'ultima traccia è quella dell'uscita; una partenza lontana ne lascia una prima.
    const traces = tracesOf(ctx.h);
    if (name === 'Guided stopped') assert.deepEqual([traces[0].header.event, traces.shift().header.notStarted], [null, 'far-start']);
    assert.equal(traces.length, 1, `${traces.length} traces`);
    check(traces[0]);
  });
}

// Il ciclo orfano può metterci più di 5 s ad accorgersi dello stacco.
for (const ms of [200, 1500, 2500, 4000]) {
  test(`Quick unplugged after ${ms} ms: the trace waits for its event`, async () => {
    const { h, A } = await setup();
    await h.click('btn-quick');
    const go = h.click('btn-quick-go');
    await h.advance(ms);
    unplug(h, A);
    await h.advance(60_000);
    await h.run(go);
    const [trace, ...rest] = tracesOf(h);
    assert.equal(rest.length, 0);
    assert.equal(trace.header.end, 'disconnect');
    assert.deepEqual(trace.header.event, h.uploadsV2.find(e => e.type === 'quick'));
    assert.ok(['preflight', 'disconnected'].includes(trace.header.event.outcome));
    assert.equal(h.eval('recorder.heldBytes'), 0, 'nothing stays in memory');
  });
}

test('a marker of another controller never enters the open trace', async () => {
  const { h } = await setup();
  await h.click('btn-quick');
  const go = h.click('btn-quick-go');
  await h.advance(1000);
  const before = h.eval('recorder.current.markers.length');
  h.eval("markTrace({}, MARK.SESSION_LEFT_OPEN); traceCommand({}, 'send', 3, 0)");
  assert.equal(h.eval('recorder.current.markers.length'), before);
  h.eval('markTrace(ds5, MARK.SESSION_LEFT_OPEN)');
  assert.equal(h.eval('recorder.current.markers.length'), before + 1, 'its own does');
  await h.run(go);
});

test('an orphan loop never writes into the next controller’s trace', async () => {
  const { h, A, B } = await setup({ devices: 2 });
  await h.click('btn-quick');
  const orphan = h.click('btn-quick-go');
  await h.advance(3000);
  unplug(h, A);
  h.hid.chooser.push(B);
  await h.run(h.click('btn-connect'));
  await h.advance(5000);
  await quick(h);
  await h.run(orphan);
  await h.advance(15_000);
  const [first, second, ...rest] = tracesOf(h);
  assert.equal(rest.length, 0);
  assert.deepEqual([first.header.end, second.header.end], ['disconnect', 'complete']);
  assert.equal(second.markers.filter(m => m.code === MARK.RUN_START).length, 1);
  assert.equal(second.markers.filter(m => m.code === MARK.RUN_END).length, 1);
  const sends = second.markers.filter(m => m.code === MARK.HID_SEND);
  assert.ok(sends.length > 0);
  assert.equal(second.markers.filter(m => m.code === MARK.HID_REPLY).length + second.markers.filter(m => m.code === MARK.HID_FAIL).length, sends.length);
});

/* ------------- 11. cosa non c'è ------------- */

test('no serial, device key, 0x80/0x81/0x20 bytes or time of day in a trace', async () => {
  const SERIAL = 'E8475SERIAL4242X';
  const { h } = await setup();
  assert.ok(JSON.stringify(h.eval('deviceInfo')).includes(SERIAL), 'the page has read it');
  await quick(h);
  await h.advance(15_000);
  const key = h.eval('deviceKey');
  assert.ok(key, 'the page derived its local key');
  const parts = decoded(h);
  assert.ok(parts.length > 0);
  for (const part of parts) {
    const text = JSON.stringify(part.header);
    assert.doesNotMatch(text, /E8475|serial|20\d\d-\d\d|color|colour/i);
    assert.ok(!part.payload.includes(Buffer.from(SERIAL)));
    for (let k = 0; k + 8 <= SERIAL.length; k++) assert.ok(!part.payload.includes(Buffer.from(SERIAL.slice(k, k + 8))));
    assert.ok(!text.includes(key));
    assert.ok(Math.max(...part.times.map(Math.abs)) < 3600 * 1e6, 'times count from the trace, not from a date');
  }
});

/* ------------- 12, 13, 14, 18. consenso e servizio ------------- */

test('notice open: recorded, nothing leaves; Keep sharing sends it', async () => {
  const { h } = await setup({ telemetryNoticeSeen: false });
  await quick(h);
  await h.advance(15_000);
  assert.deepEqual([h.traceUploads.length, h.window.__senseTraces().map(t => t.state).join()], [0, 'waiting']);
  await h.click('btn-notice-ok');
  await h.advance(1000);
  assert.equal(tracesOf(h).length, 1);
  assert.equal(h.window.__senseTraces()[0].state, 'sent');
});

test('Don’t share discards the trace for good, even if sharing comes back', async () => {
  const { h } = await setup({ telemetryNoticeSeen: false });
  await quick(h);
  await h.advance(15_000);
  await h.click('btn-notice-optout');
  assert.equal(h.eval('recorder.on'), false);
  assert.equal(h.eval('recorder.heldBytes'), 0);
  change(h, 'telemetry-consent-footer', true);
  await h.advance(60_000);
  assert.equal(h.traceUploads.length, 0);
});

test('with sharing off there is no ring; switched on, it starts empty', async () => {
  const { h } = await setup(OFF);
  await quick(h);
  await h.advance(20_000);
  assert.deepEqual([h.eval('recorder.on'), h.eval('recorder.ringReports'), h.traceUploads.length], [false, 0, 0]);
});

test('turning sharing off during a run discards that run', async () => {
  const { h, A } = await setup();
  await h.click('btn-quick');
  const go = h.click('btn-quick-go');
  await h.advance(3000);
  change(h, 'telemetry-consent-footer', false);
  await h.advance(60_000);
  await h.run(go);
  assert.ok(A.counts.end > 0, 'the calibration goes on');
  assert.equal(h.traceUploads.length, 0);
});

test('turning sharing off aborts a trace in flight', async () => {
  const { h } = await setup();
  h.traceAnswer = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  await quick(h);
  await h.advance(15_000);
  assert.equal(h.traceUploads.length, 1);
  assert.equal(h.traceUploads[0].signal.aborted, false);
  change(h, 'telemetry-consent-footer', false);
  await h.advance(60_000);
  assert.deepEqual([h.traceUploads.length, h.traceUploads[0].signal.aborted], [1, true]);
});

test('a scope 5 sharer: no trace, v1 or v2 before the answer', async () => {
  const { h } = await setup({
    telemetryNoticeSeen: false,
    storage: { 'sense-telemetry-notice': '1', 'sense-telemetry-scope': '5', 'sense-telemetry-consent': '1' },
  });
  assert.deepEqual([h.visible('telemetry-notice'), h.visible('notice-changed')], [true, true]);
  await quick(h);
  await h.advance(15_000);
  assert.deepEqual([h.uploads.length, h.uploadsV2.length, h.traceUploads.length], [0, 0, 0]);
  await h.click('btn-notice-ok');
  await h.advance(1000);
  assert.deepEqual([h.uploadsV2.filter(e => e.type === 'quick').length, tracesOf(h).length], [1, 1]);
});

test('hiding the page empties the ring', async () => {
  const { h } = await setup();
  assert.ok(h.eval('recorder.ringReports') > 500);
  h.setHidden(true);
  assert.equal(h.eval('recorder.ringReports'), 0);
  await h.advance(5000);
  assert.equal(h.eval('recorder.ringReports'), 0);
});

test('a server without the endpoint (404): one request, then nothing, and calibrations stay normal', async () => {
  const { h, A } = await setup();
  h.traceAnswer = () => 404;
  await quick(h);
  await h.advance(15_000);
  assert.equal(h.traceUploads.length, 1);
  const ends = A.counts.end;
  assert.ok(ends > 0);
  assert.ok(h.uploadsV2.some(e => e.type === 'quick'));
  h.eval('recorder').begin = () => { throw new Error('must stay off'); };
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  await rotate(h, A);
  await h.run(h.click('btn-range-done'));
  await h.advance(30_000);
  assert.equal(h.traceUploads.length, 1);
  assert.equal(A.counts.range, 2);
});

test('the localhost export keeps traces with sharing off and never exists elsewhere', async () => {
  assert.equal((await setup()).h.window.__senseTraceKeep, undefined);
  const { h } = await setup({ ...OFF, hostname: 'localhost' });
  assert.equal(typeof h.window.__senseTraceKeep, 'function');
  assert.equal(h.window.__senseTraceKeep(), true);
  await quick(h);
  await h.advance(15_000);
  assert.equal(h.traceUploads.length, 0);
  const records = await h.run(h.eval('encodeKept()'));
  assert.equal(records.length, 2);
  const part = decodePart(Buffer.from(records[1]));
  assert.equal(new DataView(Uint8Array.from(records[0]).buffer).getUint32(0, true), records[1].length);
  assert.equal(part.header.event.type, 'quick');
});
