// La condivisione spenta (e magari riaccesa) in un'altra scheda vale anche qui:
// niente di ciò che era stato registrato prima della revoca esce, né tracce né
// eventi v1 e v2. L'altra scheda scrive in localStorage e questa riceve solo
// l'evento `storage`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { change, OFF, quick, setup, tracesOf } from './helpers/trace-app.mjs';

const CONSENT = 'sense-telemetry-consent';
const SCOPE = 'sense-telemetry-scope';
// Le scritture dell'altra scheda arrivano tutte prima degli eventi, come quando
// questa è in secondo piano: rileggere il valore non basta.
function otherTab(h, ...writes) {
  for (const [key, value] of writes) {
    if (key === null) h.store.clear();
    else if (value === null) h.store.delete(key);
    else h.store.set(key, value);
  }
  for (const [key, newValue] of writes) {
    for (const fn of h.windowListeners.get('storage') ?? []) fn({ type: 'storage', key, newValue });
  }
}
const offThenOn = h => otherTab(h, [CONSENT, '0'], [CONSENT, '1']);
const boxes = h => ['telemetry-consent', 'telemetry-consent-footer'].map(id => h.$(id).checked);
const counts = h => [h.uploads.length, h.uploadsV2.length, h.traceUploads.length];

test('off then on elsewhere: a trace still recording, or in its tail, never leaves', async () => {
  const { h } = await setup();
  await quick(h);
  assert.equal(h.eval('recorder.current?.state'), 'tail');
  offThenOn(h);
  assert.equal(h.eval('recorder.current'), null);
  assert.equal(h.eval('recorder.heldBytes'), 0);
  await h.advance(60_000);
  assert.equal(h.traceUploads.length, 0);
  assert.equal(h.eval('recorder.on'), true, 'later runs are recorded again');
});

test('off then on elsewhere: a queued trace never leaves', async () => {
  const { h } = await setup();
  h.eval('ops').beginOp(); // una calibrazione in corso: la coda aspetta
  const trace = h.eval("recorder.begin({ kind: 'guided', board: 'BDM-040', fw: 7, owner: ds5 }, performance.now())");
  await h.advance(1000);
  trace.labelled = true;
  h.eval('recorder').endRun(trace, h.clock.now());
  await h.advance(11_000);
  assert.deepEqual(h.window.__senseTraces().map(t => t.state), ['waiting']);
  offThenOn(h);
  h.eval('ops').endOp();
  await h.advance(60_000);
  assert.deepEqual([h.traceUploads.length, h.window.__senseTraces()[0].state], [0, 'discarded']);
});

test('off then on elsewhere: a request in flight is aborted and not repeated', async () => {
  const { h } = await setup();
  h.traceAnswer = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  await quick(h);
  await h.advance(15_000);
  assert.equal(h.traceUploads.length, 1);
  offThenOn(h);
  await h.advance(60_000);
  assert.deepEqual([h.traceUploads.length, h.traceUploads[0].signal.aborted], [1, true]);
});

test('off then on elsewhere: a part waiting for its retry is not sent again', async () => {
  const { h } = await setup();
  h.traceAnswer = () => 503;
  await quick(h);
  await h.advance(15_000);
  assert.equal(h.traceUploads.length, 1);
  offThenOn(h);
  h.traceAnswer = () => 204;
  await h.advance(90_000);
  assert.equal(h.traceUploads.length, 1);
});

test('off elsewhere while the notice is open: everything held is dropped and the notice stays', async () => {
  const { h } = await setup({ telemetryNoticeSeen: false });
  await quick(h);
  await h.advance(15_000);
  otherTab(h, [CONSENT, '0']);
  assert.deepEqual(boxes(h), [false, false]);
  assert.equal(h.eval('recorder.on'), false);
  otherTab(h, [CONSENT, '1'], [SCOPE, '6']);
  assert.equal(h.visible('telemetry-notice'), true, 'an answer elsewhere does not answer this notice');
  assert.deepEqual(boxes(h), [true, true]);
  await h.advance(60_000);
  assert.deepEqual(counts(h), [0, 0, 0]);
  await h.click('btn-notice-ok');
  await h.advance(60_000);
  assert.equal(h.traceUploads.length, 0);
  assert.equal(h.uploads.length, 0);
  assert.ok(!h.uploadsV2.some(e => e.type === 'quick'), 'the Quick from before the revocation is gone');
});

test('localStorage.clear() elsewhere is a revocation', async () => {
  const { h } = await setup();
  await quick(h);
  otherTab(h, [null, null]);
  await h.advance(60_000);
  assert.equal(h.traceUploads.length, 0);
  assert.equal(h.eval('recorder.on'), false, 'the accepted description is gone too');
});

test('sharing turned on elsewhere without the description accepted records nothing here, and writes nothing', async () => {
  const { h } = await setup({ storage: { ...OFF.storage, [SCOPE]: '5' } });
  otherTab(h, [CONSENT, '1']);
  assert.deepEqual(boxes(h), [true, true]);
  assert.equal(h.eval('recorder.on'), false);
  assert.equal(h.store.get(SCOPE), '5');
  await quick(h);
  await h.advance(15_000);
  assert.deepEqual([h.uploadsV2.length, h.traceUploads.length], [0, 0]);
});

test('other keys and sessionStorage change nothing', async () => {
  const { h } = await setup();
  await quick(h);
  otherTab(h, ['sense-language', 'it']);
  for (const fn of h.windowListeners.get('storage')) fn({ type: 'storage', key: null, newValue: null, storageArea: {} });
  await h.advance(15_000);
  assert.equal(tracesOf(h).length, 1);
});

test('a consent that cannot be read counts as off', async () => {
  const { h } = await setup();
  await quick(h);
  h.eval('localStorage').getItem = () => { throw new Error('unreadable'); };
  await h.advance(60_000);
  assert.equal(h.traceUploads.length, 0);
  change(h, 'telemetry-consent', false); // e la pagina continua a rispondere
  assert.equal(h.peek().busy, false);
});

// "Don't share" vale anche quando localStorage rifiuta la scrittura.
for (const [how, options, say] of [
  ['the footer', {}, h => change(h, 'telemetry-consent-footer', false)],
  ['the notice', { telemetryNoticeSeen: false }, h => h.click('btn-notice-optout')],
]) {
  test(`a "no" from ${how} that cannot be saved still holds on this page, and the next load asks again`, async () => {
    const { h } = await setup(options);
    const before = counts(h);
    h.eval('localStorage').setItem = () => { throw Object.assign(new Error('full'), { name: 'QuotaExceededError' }); };
    await say(h);
    await quick(h);
    await h.advance(60_000);
    assert.deepEqual(counts(h), before);
    assert.deepEqual(boxes(h), [false, false]);
    assert.deepEqual([h.eval('telemetryEnabled()'), h.eval('recorder.on')], [false, false]);
    assert.equal(h.store.get(SCOPE) ?? null, null, 'without the accepted scope the notice comes back');
  });
}
