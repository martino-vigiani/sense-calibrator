// La registrazione diagnostica automatica e la proposta d'invio: la regola
// pura (js/diag/offer.js) e la pagina vera nell'harness (DualSense virtuale,
// registratore reale, fetch sostituito). La registrazione parte da sola alla
// connessione e resta nella scheda; dopo un esito da capire la pagina chiede
// una volta sola se mandarla, e parte solo con la conferma del modale.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadApp, makeDevice } from './helpers/app-harness.mjs';
import { VClock } from '../ops/sim/vclock.mjs';
import { diagOfferReason, driftBackReason } from '../js/diag/offer.js';

test('offer rule: only results worth a look, never a good one or one the user caused', () => {
  assert.equal(diagOfferReason(null), null);
  assert.equal(diagOfferReason({ kind: 'quick', outcome: 'centered', tone: 'ok' }), null);
  assert.equal(diagOfferReason({ kind: 'quick', outcome: 'catastrophic', tone: 'bad' }), 'quick');
  assert.equal(diagOfferReason({ kind: 'quick', outcome: 'residual-deterministic', tone: 'warn' }), 'quick');
  for (const outcome of ['preflight', 'moved', 'disconnected'])
    assert.equal(diagOfferReason({ kind: 'quick', outcome, tone: 'warn' }), null, outcome);
  assert.equal(diagOfferReason({ kind: 'guided', outcome: 'error', tone: 'bad' }), 'guided');
  assert.equal(diagOfferReason({ kind: 'range', outcome: 'range', tone: 'bad' }), 'range');
  assert.equal(diagOfferReason({ kind: 'range', outcome: 'range', tone: 'warn' }), null, 'an incomplete Range the user finished');
  assert.equal(diagOfferReason({ kind: 'range', outcome: 'range', tone: 'warn', recheck: true }), 'range-recheck');
  for (const kind of ['power-cycle', 'lost-save', 'previous-result', 'reminder'])
    assert.equal(diagOfferReason({ kind, tone: 'bad' }), null, kind);
});

test('drift-back rule: centered after the calibration, past one step at the next stable test', () => {
  assert.equal(driftBackReason({ centeredWorst: 0.555, driftWorst: 2.1, unstable: false }), 'drift-back');
  assert.equal(driftBackReason({ centeredWorst: 1.24, driftWorst: 1.24, unstable: false }), null, 'still within one step');
  assert.equal(driftBackReason({ centeredWorst: 0.555, driftWorst: 2.1, unstable: true }), null, 'a moving stick is not a drift');
  assert.equal(driftBackReason({ centeredWorst: NaN, driftWorst: 2.1, unstable: false }), null, 'no centered calibration');
  assert.equal(driftBackReason({ centeredWorst: 3, driftWorst: 4, unstable: false }), null, 'was never centered');
});

const report = h => JSON.parse(JSON.stringify(h.window.__senseDiagnostics()));

async function setup({ drift = [[3.2, -0.3], [-0.1, 0.4]], device = {}, ...load } = {}) {
  const clock = new VClock();
  const A = makeDevice(clock, { seed: 11, drift, ...device });
  const h = await loadApp({ clock, authorized: [A], ...load });
  const calls = [];
  h.window.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body });
    return { ok: true, status: 201, json: async () => ({ code: 'SC-AAAAAAAA' }) };
  };
  await h.advance(5000);
  return { h, A, clock, calls };
}
async function quick(h) {
  await h.click('btn-quick');
  await h.run(h.click('btn-quick-go'));
  await h.advance(400);
}
// Firmware che non centra mai: il centro catturato resta a 5 LSB dal riposo.
async function badQuick() {
  const s = await setup({ drift: [[6.2, 0.3], [0.2, 0.1]], device: { sf: 0 } });
  s.A.sticks[0].bias = { axis: 0, B: 5 };
  await quick(s.h);
  return s;
}
const diagPosts = calls => calls.filter(c => /\/diagnostics$/.test(c.url));

test('a calibration that did not end centered asks once; Review and send needs the confirmation', async () => {
  const { h, calls } = await badQuick();
  assert.notEqual(h.$('calib-outcome').dataset.tone, 'ok');
  assert.equal(h.visible('diag-offer'), true);
  assert.match(h.$('diag-offer-text').textContent, /It stays on this computer/);
  assert.match(h.$('btn-diag-offer-send').className, /btn-primary/, 'the send button is the primary one');
  assert.match(h.$('btn-diag-offer-dismiss').className, /btn-quiet/, 'No thanks is a quiet link');
  assert.doesNotMatch(h.$('btn-diag-offer-send').className, /btn-sm/, 'full size, larger than the notice buttons');
  assert.equal(diagPosts(calls).length, 0, 'asking sends nothing');

  await h.click('btn-diag-offer-send');
  assert.equal(h.visible('modal-diag-send'), true, 'the same confirmation as the panel');
  assert.equal(diagPosts(calls).length, 0, 'opening the confirmation sends nothing');
  await h.run(h.click('btn-diag-send-go'));
  const posts = diagPosts(calls);
  assert.equal(posts.length, 1);
  const sent = JSON.parse(posts[0].body);
  assert.ok(sent.events.some(e => e.type === 'calib' && e.event.type === 'quick'), 'the report holds the calibration');
  assert.equal(h.visible('diag-offer-actions'), false);
  assert.match(h.$('diag-offer-text').innerHTML, /Sent, thank you\.<\/b> Report code <code>SC-AAAAAAAA<\/code>/);
  const local = h.sessions().filter(s => s.kind === 'diag-offer').map(s => s.action);
  assert.deepEqual(local, ['shown', 'sent']);
});

test('No thanks closes it for the visit: a second bad result does not ask again', async () => {
  const { h, calls } = await badQuick();
  await h.click('btn-diag-offer-dismiss');
  assert.equal(h.visible('diag-offer'), false);
  await quick(h);
  assert.equal(h.visible('diag-offer'), false);
  assert.equal(diagPosts(calls).length, 0);
  assert.equal(report(h).stop, 'recording', 'the local recording goes on');
});

test('a centered Quick asks nothing; a stick that drifts back at the next test does', async () => {
  const { h, A } = await setup();
  await quick(h);
  assert.equal(h.$('calib-outcome').dataset.tone, 'ok');
  assert.equal(h.visible('diag-offer'), false);
  A.sticks[0].rest = [6, 2];
  await h.click('btn-retest');
  await h.advance(6000);
  assert.equal(h.visible('diag-offer'), true);
  assert.equal(h.sessions().filter(s => s.kind === 'diag-offer')[0].reason, 'drift-back');
});

test('Stop turns the automatic recording off for the visit; a replug does not restart it', async () => {
  const { h, A } = await setup();
  await h.click('btn-diag-open');
  await h.click('btn-diag-stop');
  assert.equal(report(h).stop, 'user');
  A.unplug();
  h.hid.fire('disconnect', A);
  await h.advance(1000);
  const B = makeDevice(h.clock, { seed: 3 });
  h.hid.authorized.push(B);
  h.hid.fire('connect', B);
  await h.advance(3000);
  assert.equal(report(h).stop, 'user', 'the stopped recording is kept, nothing new started');
});

test('at 30 minutes the automatic recording starts over', async () => {
  const { h, A } = await setup();
  await h.idle(30 * 60_000 + 3000, A);
  const r = report(h);
  assert.equal(r.stop, 'recording', 'a fresh recording');
  assert.ok(r.durMs < 10_000, `started over (${r.durMs} ms)`);
});

test('at 30 minutes an open offer holds the recording', async () => {
  const { h, A } = await badQuick();
  assert.equal(h.visible('diag-offer'), true);
  await h.idle(30 * 60_000 + 3000, A);
  const r = report(h);
  assert.equal(r.stop, 'time-limit', 'kept for the offer');
  assert.ok(r.events.some(e => e.type === 'calib' && e.event.type === 'quick'));
});

test('weights: Don\'t share and No thanks are quiet links, Review and send is the strongest button', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const cls = id => html.match(new RegExp(`id="${id}" class="([^"]*)"`))?.[1] ?? '';
  assert.match(cls('btn-notice-optout'), /\bbtn-quiet\b/);
  assert.match(cls('btn-notice-ok'), /\bbtn-primary\b/);
  assert.match(cls('btn-diag-offer-dismiss'), /\bbtn-quiet\b/);
  assert.match(cls('btn-diag-offer-send'), /\bbtn-primary\b/);
  assert.doesNotMatch(cls('btn-diag-offer-send'), /\bbtn-sm\b/);
  // Resta leggibile: il colore è --ink-3, il cui contrasto è fissato in
  // public-surface.test.js, e il bersaglio è di almeno 24 px.
  const css = fs.readFileSync(new URL('../css/style.css', import.meta.url), 'utf8');
  const quiet = css.match(/\.btn-quiet \{([^}]*)\}/)?.[1] ?? '';
  assert.match(quiet, /color: var\(--ink-3\)/);
  assert.match(quiet, /min-height: 24px/);
});
