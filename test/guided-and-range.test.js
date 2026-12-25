import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadApp, makeDevice } from './helpers/app-harness.mjs';
import { buildCalibrationUpload } from '../js/telemetry.js';
import { VClock } from '../ops/sim/vclock.mjs';
import { pageSource } from './helpers/page-modules.mjs';

// WS7 sull'app reale (harness DOM-stub, DualSense virtuale, orologio virtuale):
// il wizard guidato campiona solo con l'angolo raggiunto e gli stick fermi al
// loro punto di riposo; il range si chiude solo con una copertura vera, e
// "Finish anyway" disattiva la scrittura in memoria. Risultati del modello
// (model-verified), non verifiche hardware.

const CORNERS = [
  { tx: -0.7, ty: -0.7 },
  { tx: 0.7, ty: -0.7 },
  { tx: -0.7, ty: 0.7 },
  { tx: 0.7, ty: 0.7 },
];

async function setup({ drift = [[6, -4], [-3, 3]], seed = 21, devices = 1 } = {}) {
  const clock = new VClock();
  const devs = Array.from({ length: devices }, (_, i) => makeDevice(clock, { seed: seed + i, drift, name: `DualSense ${'AB'[i]}` }));
  const h = await loadApp({ clock, authorized: [devs[0]] });
  await h.advance(5000);
  return { h, clock, A: devs[0], B: devs[1] };
}

// La mano: spostamenti in LSB sommati alla posizione a riposo (ops/sim/fake-dualsense.mjs).
function touch(dev, entry) {
  if (entry.tail === undefined) entry.tail = 40;
  dev.touches.push(entry);
  return entry;
}
async function moveToCorner(h, dev, corner, ms = 400) {
  const t0 = h.clock.now() + 20;
  for (const stick of [0, 1]) touch(dev, { stick, t0, dur: ms, amp: [corner.tx * 120, corner.ty * 120] });
  await h.advance(ms + 250);
}
const release = (h, entry) => { entry.dur = Math.max(0, h.clock.now() - entry.t0); };

async function startWizard(h) {
  await h.click('btn-wizard');
  await h.startGuided();
}

// ------------------------------------------------------------------ wizard

test('a clean guided run takes exactly 4 gated samples and shows before → after', async () => {
  const { h, A } = await setup({ drift: [[14, -9], [-2, 3]] });
  await startWizard(h);
  assert.equal(h.peek().wizard.phase, 'corner');
  for (const c of CORNERS) {
    await moveToCorner(h, A, c);
    await h.run(h.click('btn-wizard-next'));
  }
  assert.deepEqual([A.counts.begin, A.counts.sample, A.counts.end], [1, 4, 1]);
  assert.equal(h.peek().busy, false);
  assert.equal(h.peek().unsaved, true);
  const cmp = h.peek().lastWizardComparison;
  assert.ok(cmp.measured);
  assert.ok(cmp.beforeWorst > 10 && cmp.afterWorst < 2, `${cmp.beforeWorst} → ${cmp.afterWorst}`);
  assert.match(h.$('wizard-msg').innerHTML, /Left: 1\d\.\d%[^<]* → <b>0\.6% · at floor<\/b>/);
  const ev = h.sessions().filter(s => s.kind === 'wizard').at(-1);
  assert.deepEqual([ev.done, ev.samples, ev.timeouts, ev.escaped], [true, 4, 0, false]);
  assert.equal(buildCalibrationUpload(ev), null, 'wizard events never leave the browser');
});

test('N1: one HID gap restarts the Guided first measurement before any command', async () => {
  const { h, A } = await setup({ drift: [[14, -9], [-2, 3]] });
  await h.click('btn-wizard');
  await h.toGuidedQuickZone();
  const start = h.click('btn-wizard-next');
  await h.advance(650);
  A.stopped = true;
  await h.advance(200);
  A.stopped = false; A.schedule();
  await h.run(start);
  assert.equal(A.counts.begin, 1);
  assert.equal(h.peek().wizard.phase, 'corner');
});

test('audit 06: moving final reports cannot become a centered Guided result', async () => {
  const { h, A } = await setup({ drift: [[14, -9], [-2, 3]] });
  const command = A.command.bind(A);
  const byte = A.byte.bind(A);
  let reads = 0;
  A.command = (id, buf) => {
    command(id, buf);
    if (id === 0x82 && buf[0] === 2 && buf[2] === 1)
      A.byte = (stick, axis, t) => stick === 0 && axis === 0 ? (++reads % 2 ? 115 : 140) : byte(stick, axis, t);
  };
  await startWizard(h);
  for (const c of CORNERS) {
    await moveToCorner(h, A, c);
    await h.run(h.click('btn-wizard-next'));
  }
  assert.equal(A.counts.end, 1);
  assert.match(h.$('calib-outcome').innerHTML, /not verified/i);
  assert.equal(h.$('btn-flash').disabled, false, 'unverified result requires a guarded Write');
  assert.match(h.$('banner-lock').textContent, /couldn’t be verified/i);
});

test('Start with a thumb on a stick sends nothing and can still be cancelled', async () => {
  const { h, A } = await setup();
  const thumb = touch(A, { stick: 1, t0: h.clock.now(), dur: 60_000, at: t => 25 * Math.sin(t / 40) });
  await startWizard(h);
  assert.equal(A.counts.begin, 0);
  assert.equal(h.peek().busy, false);
  assert.equal(h.visible('btn-wizard-cancel'), true);
  assert.equal(h.$('btn-wizard-next').textContent, 'Start');
  assert.match(h.$('wizard-msg').innerHTML, /Nothing was sent/);
  release(h, thumb);
  await h.advance(200);
  await h.startGuided();
  assert.equal(A.counts.begin, 1);
});

test('a touch during the start measurement is rejected before calibBegin, and Start works again once released', async () => {
  const { h, A } = await setup({ drift: [[14, -9], [-2, 3]] });
  await h.click('btn-wizard');
  const sent = A.commandLog.length;
  // l'attesa di stick fermi dura ~300 ms, poi 1 s di misura: il pollice spinge
  // lo stick sinistro di ~15% per 250 ms nel mezzo della misura
  touch(A, { stick: 0, t0: h.clock.now() + 700, dur: 250, amp: [19, 19], tail: 1 });
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.begin, 0, 'no calibBegin');
  assert.equal(A.commandLog.length, sent, 'nothing sent at all');
  assert.equal(h.peek().busy, false);
  assert.equal(h.peek().wizard.phase, 'intro');
  assert.equal(h.visible('btn-wizard-cancel'), true);
  assert.equal(h.$('btn-wizard-next').textContent, 'Start');
  assert.match(h.$('wizard-msg').innerHTML, /moved while it was being measured[\s\S]*Nothing was sent/);
  assert.equal(h.store.get('sense-power-cycle-in-tab') ?? null, null);
  // lasciato lo stick, Start parte con una tolleranza normale
  await h.advance(200);
  await h.startGuided();
  assert.equal(A.counts.begin, 1);
  assert.ok(h.peek().wizard.tol <= 0.08, `${h.peek().wizard.tol}`);
});

test('Continue without reaching the corner takes no sample and does not wait', async () => {
  const { h, A } = await setup();
  await startWizard(h);
  const t = h.clock.now();
  await h.run(h.click('btn-wizard-next'));
  assert.ok(h.clock.now() - t < 50);
  assert.equal(A.counts.sample, 0);
  assert.match(h.$('wizard-msg').innerHTML, /Neither stick reached the corner/);
  assert.equal(h.peek().wizard.timeouts, 0);
  // solo lo stick sinistro all'angolo
  touch(A, { stick: 0, t0: h.clock.now() + 10, dur: 300, amp: [-90, -90] });
  await h.advance(500);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.sample, 0);
  assert.match(h.$('wizard-msg').innerHTML, /The right stick didn’t reach the corner/);
});

test('N5: two misses at one Guided corner offer a safe stop without calibEnd', async () => {
  const { h, A } = await setup();
  await startWizard(h);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(h.visible('btn-wizard-cancel'), false);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(h.visible('btn-wizard-cancel'), true);
  assert.match(h.$('wizard-msg').innerHTML, /Stop and turn off controller/);
  h.confirmAnswer = true;
  await h.run(h.click('btn-wizard-cancel'));
  assert.deepEqual([A.counts.begin, A.counts.sample, A.counts.end], [1, 0, 0]);
  assert.ok(A.cal, 'the partial session stays open, never committed');
  assert.equal(h.eval('powerCycleApplies()'), true);
  assert.equal(h.$('btn-flash').disabled, true);
  assert.match(h.$('calib-outcome').innerHTML, /hold PS for 10 s/);
  assert.equal(h.eval('powerCycle.flagged()'), true);
});

// Telemetria v2 (27 set–12 ott): 81 Guided su 320 `disconnected`, 33 al passo
// 0 con uno stick oltre il 37% (31 con un asse a fondo scala) e fino a 15
// timeout. Il riferimento in sessione chiede entrambi gli stick entro il 50%:
// Continue e l'uscita non potevano riuscire, e l'unica uscita era il cavo.
const v2Guided = h => JSON.parse(JSON.stringify(h.window.__senseTelemetryV2()))
  .map(item => item.event).filter(e => e.type === 'guided');

test('a stick stuck near the edge at step 0: the page says why, never offers the useless escape, and Stop exits without calibEnd', async () => {
  const { h, A } = await setup({ drift: [[-90, 2], [1, -1]] });
  await startWizard(h);
  assert.equal(A.counts.begin, 0, 'a far start asks first (F1)');
  await h.run(h.click('btn-wizard-next')); // Try anyway
  assert.equal(A.counts.begin, 1, 'the session was opened');
  assert.equal(h.peek().wizard.phase, 'ref');
  assert.match(h.$('wizard-msg').innerHTML, /The left stick stays about 7\d% from center with nobody touching it/);
  assert.match(h.$('wizard-msg').innerHTML, /pressing Continue again won’t help/);
  assert.equal(h.visible('btn-wizard-cancel'), true, 'Stop after the first failed wait');
  assert.equal(h.$('btn-wizard-cancel').textContent, 'Stop and turn off controller');
  assert.doesNotMatch(h.$('wizard-handsoff').textContent, /Stick held/, 'nobody is holding a stuck stick');
  // altri tentativi: l'uscita non viene mai offerta (non tocca il limite del 50%)
  await h.run(h.click('btn-wizard-next'));
  assert.equal(h.visible('btn-wizard-cancel'), true);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(h.peek().wizard.timeouts, 3);
  assert.equal(h.visible('btn-wizard-escape'), false);
  assert.equal(A.counts.sample, 0);
  // Stop chiede conferma: annullata, il modale resta
  h.confirmAnswer = false;
  await h.click('btn-wizard-cancel');
  assert.equal(h.visible('modal-wizard'), true, 'Stop needs a confirmation');
  h.confirmAnswer = true;
  await h.click('btn-wizard-cancel');
  await h.advance(400);
  assert.equal(h.visible('modal-wizard'), false);
  assert.deepEqual([A.counts.begin, A.counts.sample, A.counts.end], [1, 0, 0], 'never a calibEnd with missing samples');
  assert.ok(A.cal, 'the session stays open in the firmware');
  assert.equal(h.peek().busy, false);
  assert.equal(h.peek().unsaved, false, 'nothing was committed');
  assert.equal(h.eval('powerCycleApplies()'), true);
  assert.equal(h.eval('powerCycle.flagged()'), true);
  assert.equal(h.$('btn-flash').disabled, true);
  const panel = h.$('calib-outcome').innerHTML;
  assert.match(panel, /Guided calibration stopped/);
  assert.match(panel, /run the drift test again/);
  assert.match(panel, /Nothing from this run was committed/);
  assert.match(panel, /hold PS for 10 s/);
  assert.match(panel, /data-outcome-action="restart"/);
  assert.match(panel, /data-outcome-action="powered-off"/);
  assert.doesNotMatch(panel, /The controller reported/, 'a user stop is not a controller error');
  const ev = h.sessions().filter(s => s.kind === 'wizard').at(-1);
  assert.deepEqual([ev.done, ev.aborted, ev.stopWhy, ev.step], [false, 'stopped', 'stuck', 0]);
  const g = v2Guided(h).at(-1);
  assert.deepEqual([g.outcome, g.needsPowerCycle, g.committed, g.step, g.timeouts], ['error', true, false, 0, 3]);
  assert.equal(v2Guided(h).length, 1, 'one v2 event, no later `disconnected`');
  // il riavvio a un click toglie il blocco, senza staccare il cavo prima
  await h.run(h.eval("runOutcomeAction('restart')"));
  A.powerCycle();
  A.unplug(); h.hid.fire('disconnect', A);
  await h.advance(1000);
  assert.equal(v2Guided(h).length, 1, 'the restart does not report the stopped run again');
  A.unplugged = false; A.open(); A.stopped = false; A.schedule();
  h.hid.fire('connect', A);
  await h.advance(5000);
  assert.equal(h.eval('powerCycleApplies()'), false);
});

// F1/F2 (telemetria v2, build 20261013): Guided con partenza ≥50% → 0/20
// completati, 16 fermi al passo 0 con la sessione aperta. Prima di calibBegin
// la pagina chiede conferma; "Try anyway" è il flusso di prima.
test('F1: a far start sends nothing, takes no power-cycle lock and focuses Close', async () => {
  const { h, A } = await setup({ drift: [[-90, 2], [1, -1]] });
  await h.click('btn-wizard');
  const sent = A.commandLog.length;
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.begin, 0, 'no calibBegin');
  assert.equal(A.commandLog.length, sent, 'nothing sent at all');
  assert.equal(h.peek().busy, false);
  assert.equal(h.peek().wizard.phase, 'intro');
  assert.equal(h.eval('powerCycleApplies()'), false);
  assert.equal(h.eval('powerCycle.flagged()'), false, 'no in-flight session flag');
  const msg = h.$('wizard-msg').innerHTML;
  assert.match(msg, /The left stick rests 7\d\.\d% from center: nothing was sent/);
  assert.match(msg, /rarely finishes/);
  assert.match(msg, /drift test again/);
  assert.doesNotMatch(msg, /already failed/);
  assert.equal(h.$('btn-wizard-cancel').textContent, 'Close');
  assert.equal(h.$('btn-wizard-cancel').hasAttribute('data-autofocus'), true);
  assert.equal(h.$('btn-wizard-next').hasAttribute('data-autofocus'), false);
  assert.equal(h.$('btn-wizard-next').textContent, 'Try anyway');
  assert.equal(h.doc.activeElement, h.$('btn-wizard-cancel'), 'focus on Close');
  const ev = h.sessions().filter(s => s.kind === 'wizard').at(-1);
  assert.deepEqual([ev.done, ev.aborted, ev.step, ev.repeat], [false, 'far-start', 0, false]);
  assert.deepEqual(ev.far, ['left']);
  assert.equal(v2Guided(h).length, 0, 'no v2 event for a far start');
  // Close chiude senza nulla da sistemare; una nuova apertura riparte da Start.
  await h.click('btn-wizard-cancel');
  await h.advance(400);
  assert.equal(h.visible('modal-wizard'), false);
  await h.click('btn-wizard');
  assert.equal(h.$('btn-wizard-next').textContent, 'Start');
  assert.equal(h.$('btn-wizard-next').hasAttribute('data-autofocus'), true);
  assert.equal(h.$('btn-wizard-cancel').hasAttribute('data-autofocus'), false);
});

test('F1: Try anyway runs today’s flow, with its v2 event', async () => {
  const { h, A } = await setup({ drift: [[-90, 2], [1, -1]] });
  await startWizard(h);
  assert.equal(A.counts.begin, 0);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.begin, 1, 'Try anyway opens the session');
  assert.equal(h.peek().wizard.phase, 'ref');
  assert.equal(h.$('btn-wizard-next').className, 'btn btn-primary');
  h.confirmAnswer = true;
  await h.click('btn-wizard-cancel');
  await h.advance(400);
  const g = v2Guided(h);
  assert.equal(g.length, 1);
  assert.deepEqual([g[0].outcome, g[0].needsPowerCycle], ['error', true]);
});

// Dentro il raggio di Quick (oltre un passo, sotto il 15%) Guided propone prima
// Quick: telemetria v2 build 20261019, dalla stessa partenza Quick finisce entro
// un passo 83 volte su 100, Guided 29, e un Guided interrotto obbliga a spegnere.
test('Q1: Guided inside Quick’s range sends nothing and offers Quick first', async () => {
  const { h, A } = await setup();
  await h.click('btn-wizard');
  const sent = A.commandLog.length;
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.begin, 0, 'no calibBegin');
  assert.equal(A.commandLog.length, sent, 'nothing sent at all');
  assert.equal(h.peek().busy, false);
  assert.equal(h.peek().wizard.phase, 'intro');
  assert.equal(h.eval('powerCycle.flagged()'), false, 'no in-flight session flag');
  const msg = h.$('wizard-msg').innerHTML;
  assert.match(msg, /Quick calibration usually does better from here: nothing was sent/);
  assert.match(msg, /inside Quick’s 15% limit/);
  assert.match(msg, /about 8 in 10 times and Guided about 3 in 10/);
  assert.match(msg, /needs a restart/);
  assert.equal(h.$('btn-wizard-cancel').textContent, 'Run Quick instead');
  assert.equal(h.visible('btn-wizard-cancel'), true);
  assert.equal(h.$('btn-wizard-cancel').hasAttribute('data-autofocus'), true);
  assert.equal(h.$('btn-wizard-next').textContent, 'Try Guided anyway');
  assert.equal(h.$('btn-wizard-next').hasAttribute('data-autofocus'), false);
  assert.equal(h.doc.activeElement, h.$('btn-wizard-cancel'), 'focus on Run Quick instead');
  const ev = h.sessions().filter(e => e.kind === 'wizard').at(-1);
  assert.deepEqual([ev.done, ev.aborted, ev.step], [false, 'quick-zone', 0]);
  assert.equal(v2Guided(h).length, 0, 'no v2 event: nothing was sent');
  // "Run Quick instead" chiude il wizard e apre Quick, senza comandi.
  await h.click('btn-wizard-cancel');
  await h.advance(400);
  assert.equal(h.visible('modal-wizard'), false);
  assert.equal(h.visible('modal-quick'), true);
  assert.equal(A.commandLog.length, sent);
});

test('Q2: Esc on the Quick proposal only closes; Try Guided anyway runs Guided with Cancel hidden', async () => {
  const { h, A } = await setup();
  await h.click('btn-wizard');
  await h.toGuidedQuickZone();
  h.keydown('Escape');
  await h.advance(400);
  assert.equal(h.visible('modal-wizard'), false);
  assert.equal(h.visible('modal-quick'), false, 'Esc never starts Quick');
  await h.click('btn-wizard');
  assert.equal(h.$('btn-wizard-next').textContent, 'Start', 'a new opening starts from Start');
  assert.equal(h.$('btn-wizard-cancel').textContent, 'Cancel');
  await h.toGuidedQuickZone();
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.begin, 1, 'Try Guided anyway opens the session');
  assert.equal(h.peek().wizard.phase, 'corner');
  assert.equal(h.visible('btn-wizard-cancel'), false, 'no stale Run Quick instead inside the session');
  assert.equal(h.$('btn-wizard-next').className, 'btn btn-primary');
  const cancel = h.$('btn-wizard-cancel');
  assert.ok(cancel.classList.contains('btn-ghost') && !cancel.classList.contains('btn-primary'));
});

test('Q3: no Quick proposal from 15%, or after Quick could not start twice on this controller', async () => {
  // 15–50%: Quick non può partire, Guided va dritto (come prima).
  const far = await setup({ drift: [[24, 0], [1, -1]] });
  await far.h.click('btn-wizard');
  await far.h.run(far.h.click('btn-wizard-next'));
  assert.equal(far.A.counts.begin, 1);
  assert.equal(far.h.peek().wizard.quickPending, false);
  // Due preflight Quick fallite: la pagina ha già messo Guided davanti.
  const { h, A } = await setup();
  h.eval('quickPreflightFailures.set(deviceKey ?? null, 2)');
  await h.click('btn-wizard');
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.begin, 1, 'Guided opens the session without asking again');
});

test('F1b: after Try anyway the Close button stays hidden while the session is open', async () => {
  // Regressione: wizardResetButtons riscriveva className e toglieva `hidden`.
  const { h, A } = await setup({ drift: [[-90, 2], [1, -1]] });
  await startWizard(h);
  const go = h.click('btn-wizard-next');
  // Dentro l'attesa del riferimento, dopo calibBegin: niente "Close" morto.
  await h.advance(2500);
  assert.equal(A.counts.begin, 1);
  assert.equal(h.peek().wizard.phase, 'ref');
  assert.equal(h.visible('btn-wizard-cancel'), false);
  await h.run(go);
});

test('F2: after a stuck Stop on this controller, the next far start says it already failed', async () => {
  const { h, A } = await setup({ drift: [[-90, 2], [1, -1]] });
  await startWizard(h);
  await h.run(h.click('btn-wizard-next')); // Try anyway
  await h.run(h.click('btn-wizard-next'));
  h.confirmAnswer = true;
  await h.click('btn-wizard-cancel');
  await h.advance(400);
  assert.equal(h.sessions().filter(s => s.kind === 'wizard').at(-1).stopWhy, 'stuck');
  // conferma dello spegnimento: il blocco va via, il controller riparte
  await h.run(h.eval("runOutcomeAction('powered-off')"));
  A.powerCycle();
  assert.equal(h.eval('powerCycleApplies()'), false);
  const begins = A.counts.begin;
  await startWizard(h);
  assert.equal(A.counts.begin, begins, 'still nothing sent');
  assert.match(h.$('wizard-msg').innerHTML, /This already failed once on this controller/);
  assert.equal(h.sessions().filter(s => s.kind === 'wizard').at(-1).repeat, true);
});

test('Stop is offered after one rest timeout at a corner, hidden during the next wait, and gone once the step succeeds', async () => {
  const { h, A } = await setup();
  await startWizard(h);
  assert.equal(h.visible('btn-wizard-cancel'), false, 'no Stop on the happy path');
  await moveToCorner(h, A, CORNERS[0]);
  const thumb = touch(A, { stick: 1, t0: h.clock.now(), dur: 60_000, amp: [30, 0] });
  await h.advance(100);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.sample, 0);
  assert.equal(h.visible('btn-wizard-cancel'), true);
  assert.match(h.$('wizard-msg').innerHTML, /The right stick settles about 2\d% away from where it rested at the start/);
  assert.match(h.$('wizard-msg').innerHTML, /Stop and turn off controller/);
  // durante l'attesa Stop non c'è (un click verrebbe ignorato)
  const wait = h.click('btn-wizard-next');
  await h.advance(1000);
  assert.equal(h.visible('btn-wizard-cancel'), false);
  await h.run(wait);
  assert.equal(h.visible('btn-wizard-cancel'), true);
  release(h, thumb);
  await h.advance(200);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.sample, 1);
  assert.equal(h.visible('btn-wizard-cancel'), false);
  assert.equal(h.peek().wizard.timeoutsAtStep, 0);
});

test('after the escape, a stick still settling outside the looser check is told to Stop', async () => {
  const { h, A } = await setup();
  await startWizard(h);
  await moveToCorner(h, A, CORNERS[0]);
  // pollice (o stick che non torna) fermo a ~31% dal riposo: oltre i 24 LSB dell'uscita
  touch(A, { stick: 0, t0: h.clock.now(), dur: 600_000, amp: [40, 0] });
  await h.advance(100);
  await h.run(h.click('btn-wizard-next'));
  await h.run(h.click('btn-wizard-next'));
  assert.equal(h.visible('btn-wizard-escape'), true);
  h.confirmAnswer = true;
  await h.click('btn-wizard-escape');
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.sample, 0, 'never sampled, escape or not');
  assert.match(h.$('wizard-msg').innerHTML, /outside even the looser check/);
  assert.equal(h.visible('btn-wizard-cancel'), true);
  await h.click('btn-wizard-cancel');
  assert.deepEqual([A.counts.sample, A.counts.end], [0, 0]);
  assert.equal(h.eval('powerCycleApplies()'), true);
  assert.equal(h.sessions().filter(s => s.kind === 'wizard').at(-1).stopWhy, 'far');
});

test('N2: an unstable final Guided measurement above 15% still disables Write', async () => {
  const { h, A } = await setup({ drift: [[14, -9], [-2, 3]] });
  const command = A.command.bind(A);
  const byte = A.byte.bind(A);
  let reads = 0;
  A.command = (id, buf) => {
    command(id, buf);
    if (id === 0x82 && buf[0] === 2 && buf[2] === 1)
      A.byte = (stick, axis, t) => stick === 0 && axis === 0 ? (++reads % 2 ? 90 : 105) : byte(stick, axis, t);
  };
  await startWizard(h);
  for (const c of CORNERS) {
    await moveToCorner(h, A, c);
    await h.run(h.click('btn-wizard-next'));
  }
  assert.equal(A.counts.end, 1);
  assert.equal(h.peek().lastWizardComparison.afterWorst >= 15, true);
  assert.match(h.$('calib-outcome').innerHTML, /Don’t save this result/);
  assert.equal(h.$('btn-flash').disabled, true);
  const modal = h.eval(`wizardResultHtml({ measured: true, worse: false, afterWorst: 16,
    sticks: [{ name: 'Left', beforeLabel: '20%', afterLabel: '16%' },
      { name: 'Right', beforeLabel: '0.6%', afterLabel: '15.8%' }],
    stickWorse: [{ name: 'Right', beforeLabel: '0.6%', afterLabel: '15.8%' }], axisWorse: [] }, false)`);
  assert.match(modal, /15% safety ceiling.*Don’t write it to memory/s);
  assert.doesNotMatch(modal, /check this change/);
});

test('N4: a Range reload lock tells the user to power off before retrying', async () => {
  const clock = new VClock();
  const A = makeDevice(clock);
  const session = new Map([['sense-range-write-lock-in-tab', '1']]);
  const h = await loadApp({ clock, authorized: [A], session });
  await h.advance(5000);
  assert.match(h.$('btn-flash').title, /turn the controller off \(hold PS for 10 s\) before trying again/i);
  assert.equal(h.$('btn-flash').disabled, true);
});

test('a thumb held at Continue produces 0 samples; after 2 timeouts the escape is offered', async () => {
  const { h, A } = await setup();
  await startWizard(h);
  await moveToCorner(h, A, CORNERS[0]);
  // il pollice resta sullo stick destro, fermo al 23%
  const thumb = touch(A, { stick: 1, t0: h.clock.now(), dur: 60_000, amp: [30, 0] });
  await h.advance(100);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.sample, 0);
  assert.equal(h.visible('btn-wizard-escape'), false);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.sample, 0);
  assert.equal(h.peek().wizard.timeouts, 2);
  assert.equal(h.visible('btn-wizard-escape'), true);
  assert.match(h.$('wizard-msg').innerHTML, /No sample was taken/);
  // lasciato lo stick, lo stesso angolo si campiona (senza uscita)
  release(h, thumb);
  await h.advance(200);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.sample, 1);
  assert.equal(h.visible('btn-wizard-escape'), false);
  assert.equal(h.peek().wizard.escaped, false);
});

test('a creeping stick finishes only through the confirmed escape', async () => {
  const { h, A } = await setup();
  await startWizard(h);
  const t0 = h.clock.now();
  // dopo il riferimento lo stick sinistro striscia di ~20 LSB: fermo per il
  // gate di stabilità, mai di nuovo al suo punto di riposo
  touch(A, { stick: 0, t0, dur: 600_000, at: (t, ax) => (ax === 0 ? 20 * (1 - Math.exp(-(t - t0) / 3000)) : 0) });
  await moveToCorner(h, A, CORNERS[0]);
  for (let i = 0; i < 4; i++) await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.sample, 0, 'no automatic relaxation');
  assert.equal(h.visible('btn-wizard-escape'), true);
  h.confirmAnswer = false;
  await h.click('btn-wizard-escape');
  assert.equal(h.peek().wizard.escaped, false, 'the escape needs a confirmation');
  h.confirmAnswer = true;
  await h.click('btn-wizard-escape');
  assert.equal(h.peek().wizard.escaped, true);
  assert.equal(h.visible('btn-wizard-escape'), false);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.sample, 1);
  for (const c of CORNERS.slice(1)) {
    await moveToCorner(h, A, c);
    await h.run(h.click('btn-wizard-next'));
  }
  assert.deepEqual([A.counts.sample, A.counts.end], [4, 1]);
  const ev = h.sessions().filter(s => s.kind === 'wizard').at(-1);
  assert.equal(ev.escaped, true);
  assert.ok(ev.timeouts >= 2);
  assert.match(h.$('wizard-msg').innerHTML, /rest check was looser/);
});

test('a calibBegin repair that committed keeps unsaved raised when a later step fails', async () => {
  const { h, A } = await setup();
  let refuseFirstBegin = true;
  const command = A.command.bind(A);
  A.command = (id, buf) => {
    command(id, buf);
    if (id === 0x82 && buf[2] === 1 && buf[0] === 1 && refuseFirstBegin) {
      refuseFirstBegin = false;
      A.response = [0x83, 1, 1, 9];
    }
  };
  A.faults.push(({ op }) => (op === 'sample' ? new Error('sample refused') : null));
  await startWizard(h);
  assert.equal(A.counts.end, 1, 'the stale-session repair committed');
  await moveToCorner(h, A, CORNERS[0]);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(h.peek().unsaved, true);
  assert.equal(h.peek().busy, false);
  // Esito nel pannello persistente (WS5), non in un toast.
  assert.match(h.$('calib-outcome').innerHTML, /Guided calibration failed/);
});

test('an HID error inside the open wizard session requires a power cycle before any other command', async () => {
  const { h, A } = await setup();
  let n = 0;
  A.faults.push(({ op }) => (op === 'sample' && ++n === 2 ? new Error('sample refused') : null));
  await startWizard(h);
  for (const c of CORNERS.slice(0, 2)) {
    await moveToCorner(h, A, c);
    await h.run(h.click('btn-wizard-next'));
  }
  assert.deepEqual([A.counts.begin, A.counts.end], [1, 0], 'session left open, nothing committed');
  assert.equal(h.peek().unsaved, false, 'an open session is not a commit');
  assert.equal(h.peek().busy, false);
  assert.equal(h.$('btn-flash').disabled, true);
  const panel = h.$('calib-outcome').innerHTML;
  assert.doesNotMatch(panel, /Nothing was changed/);
  assert.match(panel, /left mid-calibration/);
  await h.advance(1000);
  const sent = A.commandLog.length;
  await h.click('btn-quick');
  assert.equal(h.visible('modal-quick'), false);
  await h.click('btn-wizard');
  assert.equal(h.visible('modal-wizard'), false);
  assert.equal(A.commandLog.length, sent, 'the partial session is never committed by a repair');
});

test('an unplug during the wizard wait sends nothing to the next controller and shows no failure toast', async () => {
  const { h, A, B } = await setup({ devices: 2 });
  await startWizard(h);
  await moveToCorner(h, A, CORNERS[0]);
  touch(A, { stick: 0, t0: h.clock.now(), dur: 60_000, amp: [30, 0] }); // attesa lunga
  const orphan = h.click('btn-wizard-next');
  await h.advance(1000);
  A.unplug();
  h.hid.fire('disconnect', A);
  h.hid.chooser.push(B);
  await h.run(h.click('btn-connect'));
  await h.run(orphan);
  await h.advance(6000);
  assert.equal(B.counts.begin + B.counts.sample + B.counts.end, 0);
  assert.equal(h.toasts().some(t => t.startsWith('Calibration failed')), false);
  assert.equal(h.sessions().filter(s => s.kind === 'wizard').at(-1).aborted, 'disconnected');
});

// ------------------------------------------------------------------ range

function rotate(h, dev, { turns, secPerTurn = 0.8, dir = 1, amp = 127.5, sticks = [0, 1], from = h.clock.now() + 10 }) {
  const dur = turns * secPerTurn * 1000;
  for (const stick of sticks) {
    touch(dev, {
      stick, t0: from, dur, tail: 1,
      at: (t, ax) => {
        const a = dir * 2 * Math.PI * (t - from) / (secPerTurn * 1000);
        return amp * (ax === 0 ? Math.cos(a) : Math.sin(a));
      },
    });
  }
  return from + dur;
}
async function rotateBothWays(h, dev, opts = {}) {
  const end = rotate(h, dev, { turns: 2.2, ...opts });
  const end2 = rotate(h, dev, { turns: 1.2, dir: -1, from: end, ...opts });
  await h.advance(end2 - h.clock.now() + 100);
}

test('Range opens on an intro that sends nothing and says the only way out once started', async () => {
  const { h, A } = await setup();
  const sent = A.commandLog.length;
  await h.run(h.click('btn-range'));
  assert.equal(h.visible('modal-range'), true);
  assert.equal(A.counts.range, 0, 'no rangeBegin before Start');
  assert.equal(h.peek().busy, false);
  assert.equal(h.visible('range-intro'), true);
  assert.equal(h.visible('btn-range-done'), false);
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const intro = html.slice(html.indexOf('id="range-intro"'), html.indexOf('id="range-msg"')).replace(/\s+/g, ' ');
  assert.match(intro, /no Cancel/);
  assert.match(intro, /only way out without finishing is to turn the controller off/);
  assert.doesNotMatch(html, /If you close without rotating/, 'no copy promises a close that does not exist');
  assert.equal(h.visible('range-intro-pinned'), false);
  // Cancel ed Esc chiudono senza comandi.
  await h.click('btn-range-cancel');
  await h.advance(400);
  assert.equal(h.visible('modal-range'), false);
  await h.run(h.click('btn-range'));
  h.keydown('Escape');
  await h.advance(400);
  assert.equal(h.visible('modal-range'), false, 'Escape dismisses the intro');
  assert.equal(A.commandLog.length, sent);
  // Start apre la sessione: da lì niente Cancel né Esc.
  await h.run(h.click('btn-range'));
  await h.run(h.click('btn-range-start'));
  assert.equal(A.counts.range, 1);
  assert.equal(h.peek().busy, true);
  assert.equal(h.visible('btn-range-cancel'), false);
  assert.equal(h.visible('btn-range-done'), true);
  h.keydown('Escape');
  assert.equal(h.visible('modal-range'), true);
});

test('a pinned stick is warned on the Range intro that the range may never complete', async () => {
  const { h, A } = await setup();
  h.eval('centerState = { outcome: "centered", worst: 1, pinned: true, committed: true }');
  await h.run(h.click('btn-range'));
  assert.equal(h.visible('range-intro-pinned'), true);
  assert.match(h.$('range-intro-pinned').textContent, /may never reach the opposite side/);
  assert.match(h.$('range-intro-pinned').textContent, /Guided/);
  assert.equal(A.counts.range, 0);
});

test('zero motion never enables Done, not even as Finish anyway', async () => {
  const { h, A } = await setup();
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  for (let s = 0; s < 6; s++) {
    await h.advance(10_000);
    assert.equal(h.$('btn-range-done').disabled, true, `at ${(s + 1) * 10} s`);
  }
  assert.equal(h.$('range-pct').textContent, 'Coverage 0%');
  assert.match(h.$('range-hint').textContent, /turn the controller off/);
  await h.run(h.ctx.finishRange());
  assert.equal(A.counts.range, 1, 'no rangeEnd');
  assert.equal(h.peek().busy, true);
});

test('a fast rotation both ways, fed from HID with rAF at 60 Hz, gives coverage 100% and a plain Done', async () => {
  const { h, A } = await setup();
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  await rotateBothWays(h, A, { secPerTurn: 0.3 });
  await h.advance(200);
  assert.equal(h.$('range-pct').textContent, 'Coverage 100%');
  assert.equal(h.$('btn-range-done').disabled, false);
  assert.equal(h.$('btn-range-done').textContent, 'Done');
  h.confirmAnswer = false; // un range completo non chiede conferme
  await h.run(h.click('btn-range-done'));
  assert.equal(A.counts.range, 2);
  assert.equal(h.peek().unsaved, true);
  assert.equal(h.peek().rangeWriteLock, null);
  assert.equal(h.$('btn-flash').disabled, false);
  const ev = h.sessions().filter(s => s.kind === 'range').at(-1);
  assert.deepEqual([ev.allEdges, ev.reversed, ev.finishAnyway, ev.incomplete], [true, true, false, false]);
  assert.equal(buildCalibrationUpload(ev), null, 'range fields stay local');
});

test('a stored range 1.3× too narrow still reaches 100% coverage', async () => {
  const { h, A } = await setup();
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  await rotateBothWays(h, A, { amp: 1.3 * 127.5 });
  await h.advance(200);
  assert.equal(h.$('range-pct').textContent, 'Coverage 100%');
  assert.equal(h.$('btn-range-done').textContent, 'Done');
});

test('the check step measures circularity on the new range, then runs the drift test', async () => {
  const { h, A } = await setup();
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  await rotateBothWays(h, A);
  await h.run(h.click('btn-range-done'));
  assert.ok(h.peek().rangeCheck, 'the modal stays open on the check step');
  assert.equal(h.visible('modal-range'), true);
  assert.equal(h.peek().busy, false, 'the check sends nothing and holds no operation');
  assert.equal(h.$('btn-range-done').textContent, 'Skip check');
  // La riga "There is no Cancel … turn the controller off" della sessione è
  // falsa qui: c'è Skip check, e spegnere butterebbe il range appena applicato.
  assert.doesNotMatch(h.$('range-exit-hint').textContent, /no Cancel|turn the controller off/);
  assert.match(h.$('range-exit-hint').textContent, /Skip check/);
  const sent = A.commandLog.length;
  const end = rotate(h, A, { turns: 1.2 });
  await h.advance(end - h.clock.now() + 200);
  assert.match(h.$('range-hint').textContent, /^Circularity error: L \d+% · R \d+% \(about 7–10% is normal\)$/);
  assert.equal(h.$('btn-range-done').textContent, 'Run drift test');
  await h.click('btn-range-done');
  assert.equal(A.commandLog.length, sent);
  assert.ok(h.peek().driftTest, 'drift test started');
  const check = h.sessions().filter(s => s.kind === 'range-check').at(-1);
  assert.equal(check.skipped, false);
  assert.equal(check.circ.length, 2);
});

test('Finish anyway names the missing directions, needs a confirmation and disables Write', async () => {
  const { h, A } = await setup();
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  // un giro solo, in un verso, e con lo stick destro corto a sinistra
  const end = rotate(h, A, { turns: 1, sticks: [0] });
  touch(A, { stick: 1, t0: h.clock.now() + 10, dur: 3000, tail: 1, at: (t, ax) => {
    const a = 2 * Math.PI * t / 1000;
    const x = 127.5 * Math.cos(a);
    return ax === 0 ? (x < 0 ? 0.7 * x : x) : 127.5 * Math.sin(a);
  } });
  await h.advance(Math.max(end, h.clock.now() + 3100) - h.clock.now());
  assert.equal(h.$('btn-range-done').disabled, true, 'nothing before 15 s');
  await h.advance(15_000);
  assert.equal(h.$('btn-range-done').disabled, false);
  assert.equal(h.$('btn-range-done').textContent, 'Finish anyway');
  let asked = '';
  h.window.confirm = msg => { asked = msg; return false; };
  await h.run(h.click('btn-range-done'));
  assert.match(asked, /Still needed:.*R left/);
  assert.match(asked, /R: cover more of the edge/);
  assert.equal(A.counts.range, 1, 'declined: the session stays open');
  h.window.confirm = () => true;
  await h.run(h.click('btn-range-done'));
  assert.equal(A.counts.range, 2);
  assert.equal(h.peek().unsaved, true);
  assert.equal(h.peek().rangeWriteLock, 'incomplete');
  assert.equal(h.$('btn-flash').disabled, true);
  await h.advance(300); // animazione di chiusura del modale
  assert.equal(h.visible('modal-range'), false);
  const nvs = A.counts.nvs;
  await h.run(h.ctx.doFlash());
  assert.equal(A.counts.nvs, nvs, 'no NVS write while the range is incomplete');
  assert.ok(h.toasts().some(t => /Writing to memory is disabled/.test(t)));
  const ev = h.sessions().filter(s => s.kind === 'range').at(-1);
  assert.deepEqual([ev.finishAnyway, ev.incomplete], [true, true]);

  // un range completo sostituisce quello incompleto e riabilita la scrittura
  await h.advance(4000);
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  await rotateBothWays(h, A);
  await h.run(h.click('btn-range-done'));
  assert.equal(h.peek().rangeWriteLock, null);
  assert.equal(h.$('btn-flash').disabled, false);
});

test('a range already closed (code 3) disables Write without setting unsaved', async () => {
  const { h, A } = await setup();
  const command = A.command.bind(A);
  A.command = (id, buf) => { command(id, buf); if (id === 0x82 && buf[2] === 2 && buf[0] === 2) A.response = [0x83, 1, 2, 3]; };
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  await rotateBothWays(h, A);
  await h.run(h.click('btn-range-done'));
  assert.equal(h.peek().unsaved, false);
  assert.equal(h.peek().rangeWriteLock, 'closed');
  assert.equal(h.$('btn-flash').disabled, true);
});

// Il seriale che ds5.getSerial legge (0x80 [1,19] → 0x81 [1,19,2,…]); il
// DualSense virtuale di base non ne ha uno.
function withSerial(dev, serial) {
  const nvs = dev.nvsCommand.bind(dev);
  dev.nvsCommand = buf => {
    if (buf[0] === 1 && buf[1] === 19) {
      dev.nvResponse = [0x81, 1, 19, 2, ...new TextEncoder().encode(serial)];
      return;
    }
    nvs(buf);
  };
  return dev;
}

async function lockThenReplug({ serialA = null, serialB = null, reason = 'incomplete' } = {}) {
  const { h, clock, A } = await setup();
  if (serialA) {
    // ricollega A col seriale per leggere la chiave locale
    A.unplug();
    h.hid.fire('disconnect', A);
  }
  const first = serialA ? withSerial(makeDevice(clock, { seed: 31 }), serialA) : A;
  if (serialA) {
    h.hid.fire('connect', first);
    await h.advance(2000);
    assert.equal(h.peek().ds5.device, first);
  }
  h.ctx.setRangeWriteLock(reason);
  first.unplug();
  h.hid.fire('disconnect', first);
  const back = makeDevice(clock, { seed: 32 });
  if (serialB) withSerial(back, serialB);
  h.hid.fire('connect', back);
  await h.advance(2000);
  assert.equal(h.peek().ds5.device, back);
  return { h, back };
}

test('the range write lock survives a replug of the same controller (H11 unverified)', async () => {
  const { h, back } = await lockThenReplug({ serialA: 'E8475C3A1B2F', serialB: 'E8475C3A1B2F' });
  assert.equal(h.peek().rangeWriteLock, 'incomplete');
  assert.equal(h.$('btn-flash').disabled, true);
  assert.ok(h.toasts().some(t => /may still have the incomplete range calibration/.test(t)));
  const nvs = back.counts.nvs;
  await h.run(h.ctx.doFlash());
  assert.equal(back.counts.nvs, nvs, 'no NVS write after a replug');
});

test('without a readable serial the reconnected controller keeps the lock (conservative)', async () => {
  for (const reason of ['incomplete', 'closed', 'error']) {
    const { h } = await lockThenReplug({ reason });
    assert.equal(h.peek().rangeWriteLock, reason);
    assert.equal(h.$('btn-flash').disabled, true);
  }
});

test('a different controller (both serials known) does not inherit the range write lock', async () => {
  const { h } = await lockThenReplug({ serialA: 'E8475C3A1B2F', serialB: 'A1B2C3D4E5F6' });
  assert.equal(h.peek().rangeWriteLock, null);
  assert.equal(h.$('btn-flash').disabled, false);
});

// A → B → A: il blocco di A è sospeso mentre è collegato B (che scrive), e
// torna con A. Prima veniva cancellato al collegamento di B.
async function plug(h, clock, serial, seed) {
  const dev = withSerial(makeDevice(clock, { seed }), serial);
  h.hid.fire('connect', dev);
  await h.advance(2000);
  assert.equal(h.peek().ds5.device, dev);
  return dev;
}
function unplug(h, dev) {
  dev.unplug();
  h.hid.fire('disconnect', dev);
}

for (const reason of ['incomplete', 'closed', 'error']) {
  test(`A → B → A: the range write lock of A (${reason}) is suspended for B, not cleared, and returns with A`, async () => {
    const { h, back: B } = await lockThenReplug({ serialA: 'E8475C3A1B2F', serialB: 'A1B2C3D4E5F6', reason });
    assert.equal(h.peek().rangeWriteLock, null, 'B does not inherit it');
    assert.equal(h.$('btn-flash').disabled, false, 'B can write');
    unplug(h, B);
    const A2 = await plug(h, h.clock, 'E8475C3A1B2F', 33);
    assert.equal(h.peek().rangeWriteLock, reason);
    assert.equal(h.$('btn-flash').disabled, true, 'Write disabled again for A');
    assert.ok(h.toasts().some(t => /may still have the incomplete range calibration/.test(t)));
    const nvs = A2.counts.nvs;
    await h.run(h.ctx.doFlash());
    assert.equal(A2.counts.nvs, nvs, 'no NVS write on A');
  });
}

test('A → B → A: a lock set on B does not replace the suspended lock of A, and a complete range on B clears only B', async () => {
  const { h, back: B } = await lockThenReplug({ serialA: 'E8475C3A1B2F', serialB: 'A1B2C3D4E5F6' });
  h.ctx.setRangeWriteLock('closed');
  assert.equal(h.peek().rangeWriteLock, 'closed');
  // un range completo su B toglie solo il blocco di B
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  await rotateBothWays(h, B);
  await h.run(h.click('btn-range-done'));
  assert.equal(h.peek().rangeWriteLock, null);
  assert.equal(h.$('btn-flash').disabled, false);
  await h.advance(4000);
  unplug(h, B);
  await plug(h, h.clock, 'E8475C3A1B2F', 33);
  assert.equal(h.peek().rangeWriteLock, 'incomplete', 'A keeps its own lock');
  assert.equal(h.$('btn-flash').disabled, true);
});

test('a range lock left by a controller with an unreadable serial applies to every controller until each completes a range', async () => {
  const { h, back: B } = await lockThenReplug({ serialB: 'A1B2C3D4E5F6' });
  assert.equal(h.peek().rangeWriteLock, 'incomplete', 'unreadable serial: may be the same controller');
  await h.advance(4000);
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  await rotateBothWays(h, B);
  await h.run(h.click('btn-range-done'));
  assert.equal(h.peek().rangeWriteLock, null, 'B replaced its own range');
  await h.advance(4000);
  unplug(h, B);
  await plug(h, h.clock, 'C0FFEE123456', 34);
  assert.equal(h.peek().rangeWriteLock, 'incomplete', 'another known controller is still covered');
  assert.equal(h.$('btn-flash').disabled, true);
});

test('the device key is a salted hash, never the raw serial', async () => {
  const { h } = await lockThenReplug({ serialA: 'E8475C3A1B2F', serialB: 'E8475C3A1B2F' });
  const key = h.eval('[...rangeLocks.locks.keys()][0]');
  assert.match(key, /^[0-9a-f]{32}$/);
  assert.equal(h.eval('deviceKey'), key, 'same controller, same key');
  assert.ok(!key.toLowerCase().includes('e8475c3a1b2f'));
  assert.equal(h.sessions().some(s => JSON.stringify(s).includes(key)), false, 'the key never reaches an event');
});

test('no copy presents a reconnect as a way to re-enable Write', async () => {
  const src = pageSource();
  const lockCopy = src.slice(src.indexOf('function rangeLockMessage'), src.indexOf('function blockedByRangeWriteLock'));
  const confirmCopy = src.slice(src.indexOf('The range calibration is incomplete.'), src.indexOf('Finish anyway?'));
  for (const text of [lockCopy, confirmCopy]) {
    assert.doesNotMatch(text, /reconnect|unplug|replug/i);
  }
});

// Stacco mentre il rangeEnd di "Finish anyway" è in volo: il blocco va
// registrato per quel controller anche se teardown è già passato (deviceKey
// azzerato), e il ricollegamento dello stesso controller non riabilita Write.
//   late    → il rangeEnd risponde dopo il teardown (riuscito, range incompleto)
//   stall   → nessuna risposta: timeout HID (1 s), error.committed
//   unplug  → cavo staccato dopo l'invio: il receive fallisce, error.committed
async function finishAnywayThenUnplug({ serial = null, backSerial = serial, mode }) {
  const { h, clock, A } = await setup();
  let dev = A;
  if (serial) {
    A.unplug();
    h.hid.fire('disconnect', A);
    dev = withSerial(makeDevice(clock, { seed: 31 }), serial);
    h.hid.fire('connect', dev);
    await h.advance(2000);
    assert.equal(h.peek().ds5.device, dev);
  }
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  // Bordo completo, manca solo la rotazione: Finish anyway dopo 60 s.
  const end = rotate(h, dev, { turns: 1 });
  await h.advance(end - h.clock.now() + 60_500);
  assert.equal(h.$('btn-range-done').textContent, 'Finish anyway');
  assert.equal(h.peek().rangeWriteLock, 'error', 'an open Range session is locked until rangeEnd confirms closure');

  const isRangeEnd = (id, buf) => id === 0x82 && buf[2] === 2 && buf[0] === 2;
  const unplugNow = () => { dev.unplug(); h.hid.fire('disconnect', dev); };
  const send = dev.sendFeatureReport.bind(dev);
  const recv = dev.receiveFeatureReport.bind(dev);
  let rangeEndSent = false;
  dev.sendFeatureReport = (id, buf) => {
    if (!isRangeEnd(id, buf)) return send(id, buf);
    rangeEndSent = true;
    if (mode === 'stall') { dev.counts.range += 1; return new Promise(() => {}); }
    const p = send(id, buf);
    return mode === 'unplug' ? p.then(() => unplugNow()) : p;
  };
  if (mode === 'late') {
    dev.receiveFeatureReport = id => {
      const p = recv(id);
      return rangeEndSent ? new Promise(r => clock.setTimeout(() => r(p), 500)) : p;
    };
  }
  h.confirmAnswer = true;
  const done = h.click('btn-range-done');
  await h.advance(100);
  assert.ok(rangeEndSent, 'rangeEnd went out');
  if (mode !== 'unplug') {
    assert.ok(h.peek().ds5, 'rangeEnd still in flight');
    // late: il cavo resta (il receive risponde comunque); stall: staccato
    if (mode === 'stall') dev.unplug();
    h.hid.fire('disconnect', dev);
  }
  assert.equal(h.peek().ds5, null, 'teardown ran while rangeEnd was pending');
  await h.run(done);
  await h.advance(1500);

  const back = makeDevice(clock, { seed: 32 });
  if (backSerial) withSerial(back, backSerial);
  h.hid.fire('connect', back);
  await h.advance(2000);
  assert.equal(h.peek().ds5.device, back);
  return { h, back };
}

for (const { mode, reason } of [
  { mode: 'late', reason: 'incomplete' },
  { mode: 'stall', reason: 'error' },
  { mode: 'unplug', reason: 'error' },
]) {
  for (const serial of ['E8475C3A1B2F', null]) {
    test(`Finish anyway, unplug while rangeEnd is in flight (${mode}, ${serial ? 'same serial' : 'no serial'}): the replugged controller cannot write`, async () => {
      const { h, back } = await finishAnywayThenUnplug({ serial, mode });
      assert.equal(h.peek().rangeWriteLock, reason);
      assert.equal(h.$('btn-flash').disabled, true);
      assert.ok(h.toasts().some(t => /may still have the incomplete range calibration/.test(t)));
      const nvs = back.counts.nvs;
      await h.run(h.ctx.doFlash());
      assert.equal(back.counts.nvs, nvs, 'no NVS command after the replug');
    });
  }
}

test('the lock set after an unplug is keyed to the unplugged controller: a different known one does not inherit it', async () => {
  // la chiave è quella letta prima del rangeEnd, non il deviceKey (già
  // azzerato da teardown) né quella del controller che si collega dopo
  const { h } = await finishAnywayThenUnplug({ serial: 'E8475C3A1B2F', backSerial: 'A1B2C3D4E5F6', mode: 'late' });
  assert.equal(h.peek().rangeWriteLock, null);
  assert.equal(h.$('btn-flash').disabled, false);
});

// Riproduzione della revisione: uscita confermata, pollice fermo sull'angolo
// al Continue → nessun campione; lasciato lo stick → campione. Lo stick
// pulito resta pulito.
test('with the escape confirmed, a thumb held still at the corner is never sampled', async () => {
  const { h, A } = await setup();
  await startWizard(h);
  await moveToCorner(h, A, CORNERS[0]);
  // pollice sinistro fermo sull'angolo (lx≈-0.66, ly≈-0.67)
  const thumb = touch(A, { stick: 0, t0: h.clock.now(), dur: 600_000, amp: [-84, -85] });
  await h.advance(100);
  await h.run(h.click('btn-wizard-next'));
  await h.run(h.click('btn-wizard-next'));
  assert.equal(h.peek().wizard.timeouts, 2);
  assert.equal(h.visible('btn-wizard-escape'), true);
  let asked = '';
  h.window.confirm = msg => { asked = msg; return true; };
  await h.click('btn-wizard-escape');
  assert.equal(h.peek().wizard.escaped, true);
  assert.match(asked, /still waits for the sticks to be still and close to where they rested/);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.sample, 0, 'no sample with a thumb held at the corner, escape or not');
  release(h, thumb);
  await h.advance(300);
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.sample, 1);
  for (const c of CORNERS.slice(1)) {
    await moveToCorner(h, A, c);
    await h.run(h.click('btn-wizard-next'));
  }
  assert.deepEqual([A.counts.sample, A.counts.end], [4, 1]);
  const cmp = h.peek().lastWizardComparison;
  assert.ok(cmp.measured && cmp.afterWorst < 2, `after ${cmp.afterWorst}%`);
});

test('a new range session restores the "no Cancel" hint after a previous check step', async () => {
  const { h, A } = await setup();
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  assert.match(h.$('range-exit-hint').textContent, /There is no Cancel/);
  await rotateBothWays(h, A);
  await h.run(h.click('btn-range-done'));
  assert.match(h.$('range-exit-hint').textContent, /Skip check/);
  await h.click('btn-range-done'); // Skip check
  await h.advance(6000);
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  assert.match(h.$('range-exit-hint').textContent, /There is no Cancel/);
});

test('Guided on sticks already at the floor sends nothing unless forced', async () => {
  // Telemetria v2 del 28 set: un BDM-010 a 0,6% è uscito da Guided al 13%.
  const { h, A } = await setup({ drift: [[0.2, -0.3], [-0.1, 0.4]] });
  await h.click('btn-wizard');
  const sent = A.commandLog.length;
  await h.run(h.click('btn-wizard-next'));
  assert.equal(h.peek().wizard.phase, 'intro');
  assert.equal(A.counts.begin, 0, 'no calibBegin');
  assert.equal(A.commandLog.length, sent, 'nothing sent at all');
  assert.equal(h.peek().busy, false);
  assert.match(h.$('wizard-msg').innerHTML, /Already centered: nothing was sent/);
  assert.equal(h.$('btn-wizard-next').textContent, 'Calibrate anyway');
  // "Calibrate anyway" apre davvero la sessione
  await h.run(h.click('btn-wizard-next'));
  assert.equal(A.counts.begin, 1, 'forced run sends calibBegin');
});

test('Guided on sticks within one step sends nothing and points to Quick', async () => {
  // 1,24% sul peggiore: telemetria v2, Guided da qui è finita a 2,3% e 3,4%.
  const { h, A } = await setup({ drift: [[1.5, 0.3], [-0.1, 0.4]] });
  await h.click('btn-wizard');
  await h.startGuided();
  const worst = Math.max(...h.peek().wizard.before.off);
  assert.ok(worst >= 1.2 && worst <= 1.25, `start at one step, got ${worst}`);
  assert.equal(A.counts.begin, 0, 'no calibBegin');
  assert.match(h.$('wizard-msg').innerHTML, /within one step of center: nothing was sent[\s\S]*Quick calibration/);
  assert.equal(h.$('btn-wizard-next').textContent, 'Calibrate anyway');
});

test('Close on a nearly centered re-measurement only closes, even after the Quick proposal', async () => {
  // La prima misura è nel raggio di Quick, la seconda (dopo "Try Guided
  // anyway") cade entro un passo: Close non deve aprire Quick.
  const { h, A } = await setup();
  await h.click('btn-wizard');
  await h.toGuidedQuickZone();
  A.sticks[0].rest = [0.2, -0.3];
  A.sticks[1].rest = [-0.1, 0.4];
  await h.run(h.click('btn-wizard-next'));
  assert.match(h.$('wizard-msg').innerHTML, /nothing was sent/);
  const cancel = h.$('btn-wizard-cancel');
  assert.equal(cancel.textContent, 'Close');
  assert.ok(cancel.classList.contains('btn-ghost') && !cancel.classList.contains('btn-primary'));
  assert.equal(h.$('btn-wizard-next').className, 'btn btn-primary');
  await h.click('btn-wizard-cancel');
  await h.advance(400);
  assert.equal(h.visible('modal-wizard'), false);
  assert.equal(h.visible('modal-quick'), false, 'Close never opens Quick');
  assert.equal(A.counts.begin, 0, 'nothing sent');
});

// ------------------------------------------------- range: avvio rifiutato
// Telemetria v2 27/9–12/10: 9 range 'error' su 28 erano avvii falliti (durS 0,
// nessun tracker), 7 ripetuti nella stessa visita subito dopo il primo rifiuto.
// Ora il rifiuto mette il blocco di power-cycle e un pannello persistente con
// Restart: nessun nuovo comando finché il riavvio non è provato.

function refuseRangeBegin(dev) {
  const command = dev.command.bind(dev);
  dev.command = (id, buf) => {
    command(id, buf);
    if (dev.refuseRange && id === 0x82 && buf[2] === 2 && buf[0] === 1) dev.response = [0x83, 1, 2, 3];
  };
  dev.refuseRange = true;
  return dev;
}
const v2Range = h => JSON.parse(JSON.stringify(h.window.__senseTelemetryV2()))
  .map(item => item.event).filter(event => event.type === 'range');
async function restartAndReplug(h, dev) {
  await h.run(h.eval("runOutcomeAction('restart')"));
  dev.unplug(); h.hid.fire('disconnect', dev);
  await h.advance(1000);
  dev.unplugged = false; dev.open(); dev.stopped = false; dev.schedule();
  h.hid.fire('connect', dev);
  await h.advance(5000);
}

test('a refused rangeBegin asks for a restart in the outcome panel and blocks an immediate retry', async () => {
  const { h, A } = await setup();
  refuseRangeBegin(A);
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  await h.advance(300);
  assert.equal(A.counts.range, 1);
  assert.equal(h.visible('modal-range'), false);
  assert.equal(h.peek().busy, false);
  const panel = h.$('calib-outcome').innerHTML;
  assert.match(panel, /Range calibration didn’t start/);
  assert.match(panel, /Restart the controller first/);
  assert.match(panel, /data-outcome-action="restart"/);
  assert.match(panel, /data-outcome-action="powered-off"/);
  assert.equal(h.$('btn-flash').disabled, true);
  // Un nuovo tentativo subito non invia nulla: né Range né Quick né Guided.
  await h.run(h.click('btn-range'));
  assert.equal(h.visible('modal-range'), false);
  await h.click('btn-quick');
  await h.click('btn-wizard');
  await h.advance(2000);
  assert.equal(A.counts.range, 1);
  assert.equal(A.counts.begin, 0);
  assert.ok(h.toasts().some(t => /^Restart the controller/.test(t)));
  // Un solo evento v2: il comando è partito, non è un range completato.
  const events = v2Range(h);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].outcome, events[0].committed, events[0].durS, events[0].completion],
    ['error', false, 0, null]);
});

test('after a restart Range runs again; a second refusal says the restart did not help', async () => {
  const { h, A } = await setup();
  refuseRangeBegin(A);
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  await restartAndReplug(h, A);
  // Il riavvio è provato: Range riparte, il firmware rifiuta ancora.
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  await h.advance(300);
  assert.equal(A.counts.range, 2);
  assert.match(h.$('calib-outcome').innerHTML, /happened again after a restart/);
  assert.equal(v2Range(h).length, 2);
  // Un firmware che ora accetta: la sessione si apre normalmente.
  A.refuseRange = false;
  await restartAndReplug(h, A);
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  assert.equal(A.counts.range, 3);
  assert.ok(h.peek().rangeSession, 'the range session is open');
  assert.equal(h.visible('btn-range-done'), true);
});

test('a rangeBegin with no reply poisons the connection and needs a restart after reconnect', async () => {
  const { h, A } = await setup();
  const send = A.sendFeatureReport.bind(A);
  A.sendFeatureReport = (id, buf) => (id === 0x82 && buf[2] === 2 && buf[0] === 1
    ? (A.counts.range += 1, new Promise(() => {})) : send(id, buf));
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  await h.advance(2000);
  assert.equal(h.peek().ds5.poisoned !== null, true);
  assert.match(h.$('calib-outcome').innerHTML, /stopped responding/);
  assert.equal(v2Range(h).length, 1);
  A.sendFeatureReport = send;
  A.unplug(); h.hid.fire('disconnect', A);
  await h.advance(1000);
  A.unplugged = false; A.open(); A.stopped = false; A.schedule();
  h.hid.fire('connect', A);
  await h.advance(5000);
  assert.match(h.$('calib-outcome').innerHTML, /Restart the controller before calibrating/);
  await h.run(h.click('btn-range'));
  assert.equal(h.visible('modal-range'), false, 'reconnecting is not a restart');
  assert.equal(A.counts.range, 1);
});

// ----------------------------------------- range: manca solo la rotazione
// Telemetria v2: 31 incompleti su 39 avevano bordo e lati completi e
// mancavano solo giri o verso opposto (spesso lo stick destro a ~1 giro),
// chiusi con "Finish anyway" appena compariva a 15 s. Ora l'uscita arriva a
// 60 s, il suggerimento dice quanto manca per stick e Done resta com'era.

test('only rotation missing: no Finish anyway at 15 s, a per-stick instruction, then the confirmed exit at 60 s', async () => {
  const { h, A } = await setup();
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  const endLeft = rotate(h, A, { turns: 2.2, sticks: [0] });
  const endBack = rotate(h, A, { turns: 1.2, dir: -1, sticks: [0], from: endLeft });
  const endRight = rotate(h, A, { turns: 1.2, sticks: [1], from: endBack });
  await h.advance(endRight - h.clock.now() + 1500);
  await h.advance(Math.max(0, 20_000 - (h.clock.now() - h.peek().rangeSession.startTs)));
  const st = h.eval('rangeStatus(rangeSession.tracker, performance.now() - rangeSession.startTs)');
  assert.equal(st.left.complete, true);
  assert.equal(st.rotationOnly, true);
  assert.equal(h.$('btn-range-done').disabled, true, 'no exit at 20 s while only rotation is missing');
  assert.equal(h.$('btn-range-done').textContent, 'Done');
  assert.match(h.$('range-hint').textContent,
    /^The left stick is complete\. Right stick: 1 more full turn against the rim, then half a turn the other way\.$/);
  await h.advance(41_000);
  assert.equal(h.$('btn-range-done').disabled, false);
  assert.equal(h.$('btn-range-done').textContent, 'Finish anyway');
  let asked = '';
  h.window.confirm = msg => { asked = msg; return false; };
  await h.run(h.click('btn-range-done'));
  assert.match(asked, /Only rotation is missing/);
  assert.doesNotMatch(asked, /unreachable/);
  assert.equal(A.counts.range, 1, 'declined: the session stays open');
  // Girare ancora chiude normalmente, con Done e senza conferme.
  const more = rotate(h, A, { turns: 1.2, sticks: [1] });
  const back = rotate(h, A, { turns: 0.8, dir: -1, sticks: [1], from: more });
  await h.advance(back - h.clock.now() + 1500);
  assert.equal(h.$('btn-range-done').textContent, 'Done');
  h.window.confirm = () => { throw new Error('a complete range asks nothing'); };
  await h.run(h.click('btn-range-done'));
  assert.equal(A.counts.range, 2);
  assert.equal(h.peek().rangeWriteLock, null);
});

// ------------------------------------------------------------------ ricontrollo del centro dopo Range (H12)

// Telemetria v2 (27/9–12/10): dopo un range completo il centro era fuori 12
// volte su 13. Il modello non sposta il centro da solo: il test lo sposta a mano
// (posizione a riposo in LSB) dopo il range, come farebbe il firmware se H12
// fosse vero. Risultati model-verified, non verifiche hardware.
async function completeRange(h, A) {
  await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
  await rotateBothWays(h, A);
  await h.run(h.click('btn-range-done'));
}
const lockNow = h => h.eval('JSON.stringify(currentWriteLock())');

test('Range moves the center: the recheck after the drift test says so, offers Quick before saving and guards Write, with no extra HID command', async () => {
  const { h, A } = await setup({ drift: [[0.2, -0.3], [-0.1, 0.4]] });
  assert.ok(h.peek().lastDriftResult, 'the connection drift test measured the center before Range');
  await completeRange(h, A);
  assert.ok(h.peek().rangeCheck);
  // Prima del ricontrollo: Write chiede conferma, nessun invito a salvare.
  assert.match(h.$('calib-outcome').innerHTML, /drift test measures the center again/);
  assert.deepEqual(JSON.parse(lockNow(h)).reasons.map(r => r.code), ['range-center-unchecked']);
  assert.equal(h.$('calib-outcome').dataset.save, 'off');
  assert.equal(h.$('btn-flash').disabled, false, 'guarded, not disabled');
  // Il range ha spostato il centro dello stick sinistro di circa 4,7%.
  A.sticks[0].rest = [5.5, -2.5];
  const sent = A.commandLog.length;
  await h.click('btn-range-done'); // Skip check → test drift
  assert.ok(h.peek().driftTest);
  await h.advance(8000);
  assert.equal(h.peek().driftTest, null);
  assert.equal(A.commandLog.length, sent, 'the recheck sends nothing');
  const html = h.$('calib-outcome').innerHTML;
  assert.match(html, /Range applied, but the center moved/);
  assert.match(html, /The left stick moved off-center after the Range calibration\. Run Quick calibration now, before saving/);
  assert.match(html, /isn’t confirmed on hardware/);
  assert.match(html, /data-outcome-action="quick">Quick calibration</);
  assert.equal(h.$('calib-outcome').dataset.tone, 'warn');
  assert.equal(h.$('calib-outcome').dataset.save, 'off');
  const lock = JSON.parse(lockNow(h));
  assert.equal(lock.mode, 'guarded');
  assert.deepEqual(lock.reasons.map(r => r.code), ['range-center-off']);
  assert.match(h.$('banner-lock').textContent, /off-center after the Range calibration/);
  const ev = h.sessions().filter(s => s.kind === 'range-recheck').at(-1);
  assert.deepEqual([ev.verdict, ev.moved], ['off', true]);
  assert.ok(ev.before.off.every(v => v < 1.25) && ev.after.off[0] > 3, 'local history: before and after');
  // Il bottone apre Quick (nessun comando finché non si preme Calibrate).
  h.eval('runOutcomeAction("quick")');
  await h.advance(300);
  assert.equal(h.visible('modal-quick'), true);
  assert.equal(A.commandLog.length, sent);
  // Telemetria v2: nessun evento nuovo, nessun codice nuovo nel contratto.
  assert.equal(h.eval('window.__senseTelemetryV2()').some(e => e.event?.type === 'range-recheck'), false);
});

test('Range leaves the center where it was: the recheck shows no warning and Write is free', async () => {
  const { h, A } = await setup({ drift: [[0.2, -0.3], [-0.1, 0.4]] });
  await completeRange(h, A);
  const sent = A.commandLog.length;
  await h.click('btn-range-done');
  await h.advance(8000);
  assert.equal(A.commandLog.length, sent);
  const html = h.$('calib-outcome').innerHTML;
  assert.match(html, /Center checked after the Range calibration: both sticks are within 1 step of center/);
  assert.doesNotMatch(html, /off-center|moved|data-outcome-action="quick"/);
  assert.equal(h.$('calib-outcome').dataset.tone, 'ok');
  assert.equal(JSON.parse(lockNow(h)).mode, 'allowed');
  assert.equal(h.$('calib-outcome').dataset.save, 'on', 'the save invitation comes back after the check');
  assert.equal(h.sessions().filter(s => s.kind === 'range-recheck').at(-1).verdict, 'centered');
});

test('a moving drift test leaves the recheck pending; a later still one resolves it', async () => {
  const { h, A } = await setup({ drift: [[0.2, -0.3], [-0.1, 0.4]] });
  await completeRange(h, A);
  // Una mano che muove lo stick per tutto il test (e i suoi tentativi).
  touch(A, { stick: 0, t0: h.clock.now(), dur: 20_000, amp: [0, 0], at: t => 30 * Math.sin(t / 60) });
  await h.click('btn-range-done');
  await h.advance(20_000);
  assert.equal(h.peek().lastDriftResult.unstable, true);
  assert.deepEqual(JSON.parse(lockNow(h)).reasons.map(r => r.code), ['range-center-unchecked']);
  assert.equal(h.sessions().some(s => s.kind === 'range-recheck'), false);
  A.touches.length = 0;
  A.sticks[1].rest = [-4, 7];
  await h.run(h.click('btn-retest'));
  await h.advance(8000);
  assert.match(h.$('calib-outcome').innerHTML, /Range applied, but the center/);
  assert.deepEqual(JSON.parse(lockNow(h)).reasons.map(r => r.code), ['range-center-off']);
});
