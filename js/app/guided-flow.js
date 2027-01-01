// La calibrazione guidata: la procedura a quattro angoli e la sua sessione HID.
// Il cancello dei campioni è in js/calib/wizard-gate.js, il modale in
// guided-view.js.

import { CENTERED_MAX, formatOffset, GUIDED_ONLY_MIN, WITHIN_ONE_STEP_MAX } from '../calib/lattice.js';
import { DRIFT_MIN_STABLE, summarizeResult } from '../calib/measure.js';
import { hasLeftXSignature, QUICK_CATASTROPHIC_PCT } from '../calib/quick-policy.js';
import { STICK_LSB } from '../calib/sampling.js';
import {
  captureRestReferenceDetailed, checkBefore, cornerProjection, createCornerTracker, farStart, gateWizardSample,
  restTolerance, WIZARD_DEFAULTS, wizardComparison,
} from '../calib/wizard-gate.js';
import { buildGuidedEvent } from '../telemetry-v2.js';
import { MARK } from '../trace/marks.js';
import { guidedFarStartCopy, guidedOutcomeView, guidedQuickZoneCopy } from '../ui/outcome.js';
import { emitCalibV2 } from './calib-events.js';
import {
  guidedFailedFromFar, noteGuidedFarFailure, noteLeftXSignature, quickPreflightFailureCount, withLeftXNote,
} from './controller-history.js';
import { withFirmwareLine } from './device-card.js';
import { diagNote } from './diag-log.js';
import { $, esc, log, sleep } from './dom.js';
import { cancelDriftTest, startDriftTest } from './drift-test.js';
import {
  WIZARD_CORNERS, WIZARD_SIDE_INDEX, wizardHideLive, wizardResetButtons, wizardResultHtml, wizardSetDots,
  wizardShowCorner, wizardSticksPhrase,
} from './guided-view.js';
import { holdKnownBy, resetHandsOff } from './hands-off.js';
import { closeModal, openModal } from './modals.js';
import { lastNvStatus } from './nv.js';
import { clearOutcome, showOutcome } from './outcome-panel.js';
import { blockedForPowerCycle, markPowerCycle, powerCycle, writeLockChanged } from './power-cycle.js';
import { setUnsaved } from './save-step.js';
import { currentDevice, deviceKey, ds5, ops } from './session.js';
import { measureOffset, pageClock, sticks, stickSource, waitForStable } from './sticks.js';
import { syncBusyTitle } from './tab-title.js';
import { recordEvent } from './telemetry.js';
import { beginTrace, endTrace, markRun } from './traces.js';
import { adoptCenter, rememberCenterResult } from './write-lock.js';

// Stato del wizard (null fuori dalla procedura). `phase`:
//   'intro'  → Start: stick fermi, misura di partenza, calibBegin
//   'ref'    → sessione aperta, si attende il punto di riposo di riferimento
//   'corner' → angolo `corner` mostrato; Continue = gate + calibSample
//   'done'   → calibEnd fatto, confronto prima/dopo a schermo
// `step` guida i puntini (0 intro, 1–4 angoli, 5 fatto) ed è il passo
// registrato se la procedura si rompe.
export let wizard = null;
// Ultimo confronto prima/dopo del wizard: lo legge il pannello dell'esito (WS5).
let lastWizardComparison = null;

export const wizardOffersQuick = () => !!wizard?.quickPending;
export function feedWizard() { wizard?.tracker?.push(sticks); }
export function forgetWizard() { wizard = null; }

// Conferme che valgono per il prossimo Start.
// "Calibrate anyway" su stick già centrati.
let wizardForceNext = false;
// Guided da uno stick oltre refRadius (farStart): "Try anyway" prosegue.
let wizardFarForceNext = false;
// Partenza dentro il raggio di Quick (oltre un passo, sotto il 15%): il wizard
// non manda nulla e propone Quick; il secondo Start ("Try Guided anyway")
// procede. Stesso schema della partenza lontana.
let wizardQuickForceNext = false;

// Stacco o uscita dalla pagina con la procedura aperta, anche fra due click.
export function interruptWizard({ now = false } = {}) {
  const w = wizard;
  if (!w?.beginSent || w.reported || !(w.sessionOpen || w.guard || w.committed)) return;
  // Il quarto calibEnd può aver scritto in RAM prima che la verifica inizi:
  // l'assenza di una sessione aperta non rende sicuro Write senza un dopo.
  w.reported = true;
  w.interrupted = true;
  const leftOpen = !!(w.sessionOpen || w.guard);
  if (leftOpen) markPowerCycle(w.controller, w.key);
  if (w.committed) {
    const view = guidedOutcomeView({ before: w.before ?? null, after: null, committed: true });
    rememberCenterResult(view, w.key);
    if (ds5 === w.controller) {
      adoptCenter(view);
      writeLockChanged.emit();
    }
  }
  emitCalibV2(ctx => buildGuidedEvent(ctx, {
    outcome: 'disconnected', committed: !!w.committed, needsPowerCycle: leftOpen,
    step: w.step ?? 0, before: w.before, after: null,
    timeouts: w.timeouts, escaped: w.escaped, durMs: performance.now() - (w.startedAt ?? performance.now()),
  }), { device: w.device ?? null, controller: w.controller, epoch: w.op?.epoch, now, trace: w.trace });
  endTrace(w.trace);
  recordEvent('wizard', { done: false, step: w.step ?? null, before: w.before ?? null,
    samples: w.samples, timeouts: w.timeouts, escaped: w.escaped, aborted: 'disconnected' });
  noteWizardFarFailure(w);
}

// Quando il misuratore (hands-off.js) deve dire "Stick held: let go" anche se
// non vede movimento: (1) nella fase degli angoli uno stick è ancora sull'angolo (stessa
// proiezione e stessa soglia del tracker, `cornerDot`); (2) dopo un timeout
// del gate, uno stick è fuori dalla tolleranza del riferimento in sessione
// (o, senza riferimento, oltre il raggio di plausibilità). Nessuna soglia nuova.
function wizardHoldKnown(w) {
  if (!w) return false;
  if (w.phase === 'corner') {
    const p = cornerProjection(sticks, WIZARD_CORNERS[w.corner]);
    if (Math.max(p.left, p.right) >= WIZARD_DEFAULTS.cornerDot) return true;
  }
  if (!w.gateTimedOut) return false;
  // Uno stick bloccato al bordo (già oltre il 50% a mani ferme prima di
  // calibBegin) non è "tenuto": "Stick held: let go" contraddirebbe il testo.
  if (w.stuck) return false;
  if (!w.ref) return Math.hypot(sticks.lx, sticks.ly) > WIZARD_DEFAULTS.refRadius || Math.hypot(sticks.rx, sticks.ry) > WIZARD_DEFAULTS.refRadius;
  const tol = w.escaped ? Math.max(WIZARD_DEFAULTS.escapeLsb * STICK_LSB, w.tol ?? 0) : w.tol;
  return ['lx', 'ly', 'rx', 'ry'].some(a => Math.abs(sticks[a] - w.ref[a]) > tol);
}

holdKnownBy('modal-wizard', () => wizardHoldKnown(wizard));

function noteWizardFarFailure(w, { stuck = false, after = null } = {}) {
  if (!w) return;
  if (stuck || farStart(w.before).length || (after && farStart(after).length)) {
    noteGuidedFarFailure(w.key);
  }
}

// La procedura appartiene al controller su cui è partita: dopo un replug (o
// un teardown, che azzera `wizard`) il ciclo orfano non invia più nulla e non
// tocca il modale della procedura nuova.
const wizardCurrent = w => wizard === w && !w.interrupted && !!w.controller && ds5 === w.controller;
const wizardGone = () => Object.assign(new Error('Controller disconnected'), { gone: true });

// Uscita sicura a sessione aperta (fasi 'ref' e 'corner'): dopo un timeout
// del gate nello stesso passo, o dopo 2 angoli mancati. Telemetria v2 (27
// set–12 ott): 81 sessioni Guided su 320 finivano `disconnected`, tutte con la
// sessione aperta, 33 al passo 0 e 39 al primo angolo, con fino a 15 timeout:
// fuori dai due angoli mancati non c'era nessuna uscita, solo staccare il cavo
// o chiudere la pagina. Stop fa la stessa cosa (nessun calibEnd, blocco di
// spegnimento) ma lo dice e offre il riavvio. Mai durante un'attesa (`running`).
function wizardStopOffered(w) {
  return !!w && (w.phase === 'ref' || w.phase === 'corner')
    && (w.timeoutsAtStep >= 1 || w.cornerMissesAtStep >= 2);
}
function syncWizardStop(w) {
  const btn = $('btn-wizard-cancel');
  const show = wizardStopOffered(w);
  if (show) btn.textContent = 'Stop and turn off controller';
  btn.classList.toggle('hidden', !show);
}

// Timeout del gate: nessun campione. Il riferimento non si allarga da solo;
// dopo `escapeAfter` timeout compare l'uscita esplicita, se può servire.
// `diagnosis` (wizard-gate.js, diagnoseRestTimeout) decide solo il testo.
function wizardTimeout(w, diagnosis = null) {
  w.timeouts += 1;
  w.timeoutsAtStep += 1;
  w.gateTimedOut = true;
  w.lastWhy = diagnosis?.why ?? 'moving';
  const refPhase = w.phase === 'ref';
  const far = diagnosis?.why === 'far' ? diagnosis.far : [];
  // Passo 0, stick fermo oltre il raggio di plausibilità del riferimento: il
  // limite non si allarga mai (nemmeno con l'uscita), quindi né Continue né
  // l'uscita possono riuscire finché resta lì. Se lo stesso stick era già oltre
  // il 50% nella misura di partenza (a mani ferme, prima di calibBegin), è
  // quasi certamente bloccato al bordo, non tenuto da un pollice.
  w.stuck = refPhase && far.length > 0
    && far.every(side => (w.before?.off?.[WIZARD_SIDE_INDEX[side]] ?? 0) >= WIZARD_DEFAULTS.refRadius * 100);
  const escapeUseless = refPhase && far.length > 0;
  const offerEscape = !w.escaped && !escapeUseless && w.timeouts >= WIZARD_DEFAULTS.escapeAfter;
  $('btn-wizard-escape').classList.toggle('hidden', !offerEscape);
  syncWizardStop(w);
  const escapeHint = offerEscape
    ? '<br>If your stick never settles at the same point, use <b>My stick doesn’t rest still</b>.'
    : '';
  const stopHint = '<br>If this keeps failing, <b>Stop and turn off controller</b> ends the calibration without committing it.';
  let msg;
  if (diagnosis?.why === 'no-data') {
    msg = 'The controller stopped sending stick readings. No sample was taken. Check the USB cable, then press <b>Continue</b>.'
      + stopHint;
  } else if (refPhase && far.length) {
    const s = wizardSticksPhrase(far, diagnosis.radius);
    msg = w.stuck
      ? `<b>${s.what} ${s.verb} about ${s.amount} from center with nobody touching ${far.length === 2 ? 'them' : 'it'}.</b> `
        + 'Guided calibration needs a resting point within 50% of center, so pressing Continue again won’t help. '
        + 'The stick is probably stuck near the edge. Choose <b>Stop and turn off controller</b>.'
      : `<b>${s.what} ${s.verb} about ${s.amount} from center.</b> Guided calibration needs a resting point within 50% of center. `
        + '<b>Let go of both sticks</b>, then press <b>Continue</b>. If nobody is touching them, pressing Continue again won’t help: '
        + 'choose <b>Stop and turn off controller</b>.';
  } else if (far.length && diagnosis.dist) {
    const s = wizardSticksPhrase(far, diagnosis.dist);
    msg = `<b>${s.what} ${s.settle} about ${s.amount} away from where ${far.length === 2 ? 'they' : 'it'} rested at the start.</b> `
      + 'No sample was taken. <b>Let go of both sticks</b>, wait until they settle, then press <b>Continue</b>.';
    msg += offerEscape ? escapeHint
      : w.escaped ? '<br>That is outside even the looser check. If nobody is touching the sticks, choose <b>Stop and turn off controller</b>.'
        : stopHint;
  } else {
    msg = `${refPhase ? 'The sticks did not come to rest.' : 'The sticks are still moving or being touched.'} No sample was taken. `
      + '<b>Let go of both sticks</b>, wait until they settle, then press <b>Continue</b>.'
      + (offerEscape ? escapeHint : stopHint);
  }
  $('wizard-msg').innerHTML = msg;
}

// Come è finita un'attesa, per il marcatore G_WAIT_END.
const waitEnd = why => ({ corner: 1, far: 3, 'no-data': 4 })[why] ?? 2;

// Punto di riposo di riferimento, preso a sessione aperta (stesso frame dei
// campioni). Serve anche con l'uscita esplicita: è il centro del raggio largo
// dell'uscita, che non toglie mai il controllo di posizione.
async function wizardCaptureRef(w, ensure, isCancelled) {
  const btn = $('btn-wizard-next');
  btn.textContent = 'Waiting…';
  $('wizard-msg').innerHTML = 'Keep your hands off the sticks: measuring where they rest…';
  markRun(w.trace, MARK.G_WAIT, 0);
  const { center: ref, diagnosis } = await captureRestReferenceDetailed(stickSource, pageClock, { escaped: w.escaped, isCancelled });
  ensure();
  markRun(w.trace, MARK.G_WAIT_END, 0, ref ? 0 : waitEnd(diagnosis?.why));
  if (!ref) {
    btn.textContent = 'Continue';
    wizardTimeout(w, diagnosis);
    return;
  }
  w.ref = ref;
  w.gateTimedOut = false;
  w.stuck = false;
  w.timeoutsAtStep = 0;
  w.cornerMissesAtStep = 0;
  w.phase = 'corner';
  w.corner = 0;
  w.step = 1;
  w.tracker = createCornerTracker(WIZARD_CORNERS[0]);
  $('btn-wizard-escape').classList.add('hidden');
  wizardShowCorner(0);
  markRun(w.trace, MARK.G_CORNER, 1);
  btn.textContent = 'Continue';
  wizardSetDots(1);
}

async function wizardSampleCorner(w, ensure, isCancelled) {
  const btn = $('btn-wizard-next');
  const i = w.corner;
  btn.textContent = 'Waiting…';
  $('wizard-msg').innerHTML = 'Waiting for both sticks to rest…';
  markRun(w.trace, MARK.G_WAIT, w.step);
  const gate = await gateWizardSample(stickSource, pageClock, {
    tracker: w.tracker, ref: w.ref, tol: w.tol, escaped: w.escaped, isCancelled,
  });
  ensure();
  markRun(w.trace, MARK.G_WAIT_END, w.step, gate.ok ? 0 : waitEnd(gate.reason === 'corner' ? 'corner' : gate.diagnosis?.why));
  if (!gate.ok) {
    btn.textContent = 'Continue';
    if (gate.reason === 'corner') {
      // Angolo non raggiunto: nessuna attesa e nessun campione. Non conta come
      // timeout (non è uno stick che non si ferma).
      w.cornerMisses += 1;
      w.cornerMissesAtStep += 1;
      const what = gate.missing.length === 2
        ? 'Neither stick reached the corner.'
        : `The ${gate.missing[0]} stick didn’t reach the corner.`;
      // Quale asse è rimasto corto: spingere solo di lato o solo in alto non
      // basta più, e senza dirlo l'utente non capirebbe perché.
      const short = (gate.axes ?? []).filter(m => m.axes.length === 1)
        .map(m => `the ${m.side} stick needs to go further ${m.axes[0] === 'x' ? 'sideways' : (WIZARD_CORNERS[i].ty < 0 ? 'up' : 'down')}`);
      const hint = short.length ? ` Push all the way into the corner: ${short.join(', and ')}.` : ' Push both sticks all the way into the corner.';
      const exit = w.cornerMissesAtStep >= 2
        ? ' If this corner cannot be reached, choose <b>Stop and turn off controller</b>. No partial sample will be committed.' : '';
      wizardShowCorner(i, `<b>${what}</b>${hint} No sample was taken.${exit}`);
      syncWizardStop(w);
    } else {
      wizardTimeout(w, gate.diagnosis ?? null);
    }
    return;
  }
  await w.controller.calibSample();
  ensure();
  w.samples += 1;
  w.cornerMissesAtStep = 0;
  w.timeoutsAtStep = 0;
  $('btn-wizard-cancel').classList.add('hidden');
  w.gateTimedOut = false;
  $('btn-wizard-escape').classList.add('hidden');
  if (i < WIZARD_CORNERS.length - 1) {
    w.corner = i + 1;
    w.step = i + 2;
    w.tracker.reset(WIZARD_CORNERS[w.corner]);
    wizardShowCorner(w.corner);
    markRun(w.trace, MARK.G_CORNER, w.step);
    btn.textContent = 'Continue';
    wizardSetDots(w.step);
    return;
  }
  // Quarto campione: chiusura della sessione e confronto prima/dopo.
  w.tracker = null;
  btn.textContent = 'Saving…';
  await sleep(400);
  ensure();
  await w.controller.calibEnd();
  w.sessionOpen = false;
  powerCycle.releaseGuard(w.guard);
  w.guard = null;
  w.committed = true;
  markRun(w.trace, MARK.COMMITTED);
  setUnsaved(true);
  ensure();
  markRun(w.trace, MARK.G_VERIFY);
  const measuredAfter = await measureOffset();
  markRun(w.trace, MARK.G_VERIFY_END, measuredAfter?.stableFraction >= DRIFT_MIN_STABLE ? 1 : 0);
  // La mediana di uno stick in movimento può cadere al centro per caso.
  // Conserviamo la frazione stabile prima della sintesi e non la chiamiamo
  // verifica quando la misura grezza non supera il gate del test drift.
  const catastrophic = measuredAfter && Math.max(measuredAfter.left.offset, measuredAfter.right.offset) >= QUICK_CATASTROPHIC_PCT;
  const after = measuredAfter && (measuredAfter.stableFraction >= DRIFT_MIN_STABLE || catastrophic)
    ? summarizeResult(measuredAfter) : null;
  ensure();
  ops.endOp(w.op);
  w.phase = 'done';
  w.step = 5;
  wizardSetDots(5);
  const comparison = wizardComparison(w.before, after);
  lastWizardComparison = comparison;
  w.reported = true;
  // Firma X sinistra solo da un dopo VERIFICATO (stabile): un dopo instabile
  // tenuto solo perché ≥15% non basta a limitare le Quick successive.
  const leftXSeen = !!after && measuredAfter.stableFraction >= DRIFT_MIN_STABLE && hasLeftXSignature(after.xy);
  if (leftXSeen) noteLeftXSignature(w.key);
  // Solo locale (il payload v1 porta soltanto sessioni quick).
  recordEvent('wizard', {
    done: true, before: w.before ?? null, after,
    samples: w.samples, timeouts: w.timeouts, cornerMisses: w.cornerMisses, escaped: w.escaped,
    ...(leftXSeen ? { leftXSignature: true, board: w.device?.board ?? null } : {}),
  });
  // Completata ma ancora oltre refRadius: per F1 conta come un fallimento.
  if (after && farStart(after).length) noteWizardFarFailure(w, { after });
  emitCalibV2(ctx => buildGuidedEvent(ctx, {
    outcome: 'done', committed: true, needsPowerCycle: false, step: 5, before: w.before, after,
    timeouts: w.timeouts, escaped: w.escaped, durMs: performance.now() - w.startedAt,
  }), { device: w.device, controller: w.controller, epoch: w.op?.epoch, trace: w.trace });
  endTrace(w.trace);
  $('wizard-diagram').classList.add('hidden');
  wizardHideLive();
  // Prima e dopo anche nel pannello persistente (WS5), con lo stesso blocco di
  // Write della rapida (peggiore dell'inizio, ≥15%, asse incollato).
  showOutcome(withLeftXNote(guidedOutcomeView({ before: w.before ?? null, after }, { nvStatus: lastNvStatus }), w.key));
  $('wizard-msg').innerHTML = `${wizardResultHtml(comparison, w.escaped)}<br>The result stays on the page after you close this.`;
  btn.textContent = 'Done';
}

export async function wizardNext() {
  const w = wizard;
  if (!ds5 || !w || w.running) return;
  const btn = $('btn-wizard-next');
  btn.disabled = true;
  w.running = true;
  const ensure = () => { if (!wizardCurrent(w)) throw wizardGone(); };
  const isCancelled = () => !wizardCurrent(w);
  try {
    if (w.phase === 'intro') {
      // Cancel va nascosto e `busy` alzato PRIMA di qualunque await: durante
      // l'attesa il modale è ancora a schermo, e un Cancel in quella finestra
      // chiuderebbe il modale lasciando `busy` a true per sempre — bloccando
      // ogni calibrazione successiva fino al reload.
      $('btn-wizard-cancel').classList.add('hidden');
      w.op = ops.beginOp();
      w.trace = beginTrace('guided', ds5);
      diagNote('start', { op: 'guided' });
      w.startedAt = performance.now();
      w.device = currentDevice();
      w.controller = ds5;
      w.key = deviceKey;
      clearOutcome();
      btn.textContent = 'Measuring…';
      $('wizard-msg').innerHTML = 'Keep your hands off the sticks for a moment…';
      // Stick fermi prima di qualunque comando: con un pollice sullo stick
      // non parte nulla e la procedura si può ancora annullare.
      markRun(w.trace, MARK.G_SETTLE);
      const held = await waitForStable({
        spread: WIZARD_DEFAULTS.spread, holdMs: WIZARD_DEFAULTS.holdMs, timeoutMs: WIZARD_DEFAULTS.timeoutMs, isCancelled,
      });
      ensure();
      if (!held) {
        endTrace(w.trace, { notStarted: 'moving' });
        ops.endOp(w.op);
        w.op = null;
        w.controller = null;
        $('btn-wizard-cancel').classList.remove('hidden');
        clearWizardFarForce(w);
        btn.textContent = 'Start';
        $('wizard-msg').innerHTML = 'The sticks are moving or being touched. <b>Let go of both sticks</b>, then press '
          + '<b>Start</b> again. Nothing was sent to the controller.';
        return;
      }
      // Misura di partenza: il wizard è il percorso per il drift ostinato, cioè
      // i casi più informativi. È anche il "prima" del confronto finale (stesso
      // frame calibrato del "dopo"), e il suo rumore fissa la tolleranza.
      markRun(w.trace, MARK.G_BASELINE);
      const measured = await measureOffset(1000);
      ensure();
      // Un tocco nel secondo di misura fa esplodere il rumore, e con esso la
      // tolleranza del riferimento: la misura disturbata si rifiuta qui, PRIMA
      // di calibBegin, come uno stick non fermo all'avvio. Nessun comando è
      // partito, la procedura si può ancora annullare.
      const beforeCheck = checkBefore(measured);
      markRun(w.trace, MARK.G_BASELINE_END, beforeCheck.ok ? 1 : 0);
      if (!beforeCheck.ok) {
        endTrace(w.trace, { notStarted: beforeCheck.reason });
        ops.endOp(w.op);
        w.op = null;
        w.controller = null;
        $('btn-wizard-cancel').classList.remove('hidden');
        clearWizardFarForce(w);
        btn.textContent = 'Start';
        log(`Guided calibration: start measurement rejected (${beforeCheck.reason}); nothing sent.`);
        $('wizard-msg').innerHTML = (beforeCheck.reason === 'no-data'
          ? 'The controller stopped sending stick readings while they were being measured. Check the cable, then press '
          : 'A stick moved while it was being measured. <b>Let go of both sticks</b>, then press ')
          + '<b>Start</b> again. Nothing was sent to the controller.';
        return;
      }
      w.before = summarizeResult(measured);
      // Partenza già centrata o entro un passo: nessun comando. Guided da stick
      // quasi perfetti può solo lasciarli o spostarli: telemetria v2 del 28 set,
      // 0,6% → 13% (BDM-010) e 1,2% → 2,3% (BDM-020); il 27 set 1,2% → 3,4%.
      // Quick si ferma solo al pavimento; Guided anche a un passo, perché
      // per l'ultimo passo Quick è la strada giusta. "Calibrate anyway" la forza.
      const startWorst = Math.max(...w.before.off);
      if (!wizardForceNext && startWorst <= WITHIN_ONE_STEP_MAX) {
        endTrace(w.trace, { notStarted: 'already-centered' });
        ops.endOp(w.op);
        w.op = null;
        w.controller = null;
        wizardForceNext = true;
        // Una proposta di Quick o di partenza lontana dal giro prima non vale
        // più: senza questo, "Close" aprirebbe Quick (cancelWizard).
        clearWizardFarForce(w);
        $('btn-wizard-cancel').classList.remove('hidden');
        $('btn-wizard-cancel').textContent = 'Close';
        btn.textContent = 'Calibrate anyway';
        const floor = startWorst < CENTERED_MAX;
        log(`Guided calibration: sticks already ${floor ? 'centered' : 'within one step'}; nothing sent.`);
        $('wizard-msg').innerHTML = floor
          ? `<b>Already centered: nothing was sent.</b> Both sticks read ${esc(formatOffset(startWorst))}, `
            + 'the measurement limit.'
          : `<b>Already within one step of center: nothing was sent.</b> The worst stick reads ${esc(formatOffset(startWorst))}. `
            + 'This close to center Guided often makes it worse: run <b>Quick calibration</b> instead.';
        return;
      }
      // "Calibrate anyway" ha già confermato Guided su uno stick quasi centrato:
      // la proposta di Quick non si ripete.
      const forcedNearCenter = wizardForceNext;
      wizardForceNext = false;
      // Dentro il raggio di Quick: Quick fa molto meglio di Guided dalla stessa
      // partenza (QUICK_VS_GUIDED in js/ui/outcome.js: 83% contro 29% entro un
      // passo, telemetria v2 build 20261019), e un Guided interrotto obbliga a
      // spegnere. Nessun comando, Quick come azione principale; dalla seconda
      // preflight Quick fallita su questo controller la pagina ha già messo
      // Guided davanti, e qui non lo si rimanda indietro.
      if (!wizardQuickForceNext && !forcedNearCenter && startWorst < GUIDED_ONLY_MIN
          && quickPreflightFailureCount(w.key) < 2) {
        endTrace(w.trace, { notStarted: 'quick-zone' });
        ops.endOp(w.op);
        w.op = null;
        w.controller = null;
        wizardQuickForceNext = true;
        w.quickPending = true;
        const cancel = $('btn-wizard-cancel');
        cancel.classList.remove('hidden');
        cancel.textContent = 'Run Quick instead';
        cancel.classList.remove('btn-ghost');
        cancel.classList.add('btn-primary');
        cancel.setAttribute('data-autofocus', '');
        btn.removeAttribute('data-autofocus');
        btn.classList.remove('btn-primary');
        btn.classList.add('btn-secondary');
        btn.textContent = 'Try Guided anyway';
        const copy = guidedQuickZoneCopy({ worst: startWorst });
        log(`Guided calibration: worst stick ${startWorst.toFixed(1)}% is inside Quick’s range; nothing sent.`);
        $('wizard-msg').innerHTML = `<b>${esc(copy.lead)}</b> ${copy.lines.map(esc).join(' ')}`;
        recordEvent('wizard', { done: false, step: 0, before: w.before, aborted: 'quick-zone' });
        return;
      }
      if (wizardQuickForceNext) {
        wizardQuickForceNext = false;
        w.quickPending = false;
        wizardResetButtons();
      }
      // Partenza lontana (≥ refRadius): Guided da qui riesce di rado e, se
      // fallisce al passo 0, lascia la sessione aperta e obbliga a riavviare.
      // Un blocco netto non è lecito (la misura è nel frame calibrato, la
      // sessione in un altro, H0): nessun comando, conferma esplicita.
      // openSessionGuard non è ancora stato chiamato: nessun segno di sessione.
      const far = farStart(w.before);
      if (far.length && !wizardFarForceNext) {
        endTrace(w.trace, { notStarted: 'far-start' });
        ops.endOp(w.op);
        w.op = null;
        w.controller = null;
        wizardFarForceNext = true;
        const repeat = guidedFailedFromFar(w.key);
        const cancel = $('btn-wizard-cancel');
        cancel.classList.remove('hidden');
        cancel.textContent = 'Close';
        cancel.classList.remove('btn-ghost');
        cancel.classList.add('btn-primary');
        cancel.setAttribute('data-autofocus', '');
        btn.removeAttribute('data-autofocus');
        btn.classList.remove('btn-primary');
        btn.classList.add('btn-secondary');
        btn.textContent = 'Try anyway';
        w.farPending = true;
        const copy = guidedFarStartCopy({ far, repeat });
        log(`Guided calibration: start ${far.map(st => `${st.side} ${st.offset.toFixed(1)}%`).join(', ')} beyond the reference radius; nothing sent.`);
        $('wizard-msg').innerHTML = `<b>${esc(copy.lead)}</b> ${copy.lines.map(esc).join(' ')}`;
        recordEvent('wizard', { done: false, step: 0, before: w.before, aborted: 'far-start',
          far: far.map(st => st.side), repeat });
        return;
      }
      if (wizardFarForceNext) {
        wizardFarForceNext = false;
        w.farPending = false;
        wizardResetButtons();
      }
      w.tol = restTolerance(w.before);
      // Il segno di sessione in volo va scritto PRIMA del comando (vedi
      // openSessionGuard): un reload fra due angoli torna bloccato.
      const repair = powerCycle.repairAllowed;
      w.guard = powerCycle.openGuard();
      w.beginSent = true;
      const begun = await w.controller.calibBegin({ repair });
      w.sessionOpen = true;
      // La riparazione di una sessione rimasta aperta può aver committato:
      // la RAM è già cambiata.
      if (begun?.committed) {
        w.committed = true;
        markRun(w.trace, MARK.COMMITTED);
        setUnsaved(true);
      }
      ensure();
      w.phase = 'ref';
      await wizardCaptureRef(w, ensure, isCancelled);
    } else if (w.phase === 'ref') {
      // Stop non è cliccabile durante l'attesa: ricompare se fallisce di nuovo.
      $('btn-wizard-cancel').classList.add('hidden');
      await wizardCaptureRef(w, ensure, isCancelled);
    } else if (w.phase === 'corner') {
      $('btn-wizard-cancel').classList.add('hidden');
      await wizardSampleCorner(w, ensure, isCancelled);
    } else {
      closeModal('modal-wizard');
      setUnsaved(true);
      startDriftTest();
    }
  } catch (error) {
    ops.endOp(w.op);
    w.tracker = null;
    const gone = error.gone || !wizardCurrent(w);
    // Anche il wizard fallito è un dato: registra dove si è rotto. Il flag
    // impedisce un secondo evento se a lanciare è stato il codice DOM che segue
    // l'evento di successo: quella procedura è riuscita, e contarla anche come
    // fallita sporcherebbe il rapporto successi/fallimenti del dataset.
    if (!w.reported) {
      w.reported = true;
      // v2 solo se un comando è partito (calibBegin): un avvio rifiutato
      // prima non lascia il catch, e un errore della misura iniziale non ha
      // toccato il controller.
      if (w.beginSent) {
        emitCalibV2(ctx => buildGuidedEvent(ctx, {
          outcome: gone ? 'disconnected' : 'error',
          committed: error.committed === true || !!w.committed,
          needsPowerCycle: w.sessionOpen === true || error.openSession === true,
          step: w.step ?? 0, before: w.before, after: null,
          timeouts: w.timeouts, escaped: w.escaped, durMs: performance.now() - (w.startedAt ?? performance.now()),
        }), { device: w.device ?? null, controller: w.controller, epoch: w.op?.epoch, trace: w.trace });
      }
      recordEvent('wizard', {
        done: false,
        step: w.step ?? null,
        before: w.before ?? null,
        samples: w.samples, timeouts: w.timeouts, escaped: w.escaped,
        ...(gone ? { aborted: 'disconnected' } : { err: String(error.message || error).slice(0, 120) }),
      });
      if (w.beginSent) noteWizardFarFailure(w);
    }
    endTrace(w.trace);
    // Errore (o scollegamento) dopo un calibBegin riuscito e prima del
    // calibEnd: la sessione resta aperta nel firmware con 1–3 angoli. Come per
    // lo stallo della rapida, niente altri comandi finché il controller non
    // viene spento: il prossimo calibBegin sarebbe rifiutato e la sua
    // riparazione (calibEnd) committerebbe quel parziale. Un avvio rifiutato
    // senza riparazione (`openSession`) lascia aperta la sessione di prima.
    // Il blocco va segnato anche se il controller si è staccato: segue la
    // chiave e torna al ricollegamento.
    const leftOpen = w.sessionOpen === true || error.openSession === true;
    if (leftOpen) markPowerCycle(w.controller, w.key);
    else powerCycle.releaseGuard(w.guard);
    // Scollegato: il teardown ha già chiuso tutto e il controller nuovo non
    // eredita né il modale né lo stato "non salvato" di questo.
    if (gone) return;
    // Una sessione solo aperta non ha cambiato la RAM: il blocco basta.
    if (error.committed || w.committed) setUnsaved(true);
    closeModal('modal-wizard');
    showOutcome(withFirmwareLine(guidedOutcomeView(
      { before: w.before ?? null, error, committed: error.committed === true || !!w.committed, leftOpen },
      { nvStatus: lastNvStatus },
    ), w.device, leftOpen && (w.step ?? 0) === 0));
    log(`Wizard error: ${error.message}`);
  } finally {
    w.running = false;
    btn.disabled = false;
    syncBusyTitle();
    // Partenza lontana: il fuoco va su Close (che ora porta data-autofocus),
    // come per "Calibrate anyway" della rapida: il bottone premuto era stato
    // disabilitato e il fuoco era passato al pannello.
    if ((w.farPending || w.quickPending) && wizard === w && !$('modal-wizard').classList.contains('hidden')) {
      $('btn-wizard-cancel').focus({ preventScroll: true });
    }
  }
}

// Bottoni del wizard come all'apertura (dopo "Try anyway" o un nuovo avvio).
// Dopo un "Try anyway" che non arriva a calibBegin (stick mossi, misura
// disturbata): bottoni normali e l'avviso di partenza lontana torna a valere.
function clearWizardFarForce(w) {
  if (!wizardFarForceNext && !wizardQuickForceNext) return;
  wizardFarForceNext = false;
  wizardQuickForceNext = false;
  if (w) { w.farPending = false; w.quickPending = false; }
  wizardResetButtons();
  $('btn-wizard-cancel').textContent = 'Cancel';
}

// Uscita esplicita per uno stick che non torna mai allo stesso punto: dopo
// `escapeAfter` timeout, con conferma, registrata in locale. Allarga il
// controllo di posizione a un raggio fisso (WIZARD_DEFAULTS.escapeLsb) attorno
// al riferimento, senza toglierlo: un pollice fermo sull'angolo o sul bordo
// resta fuori. La finestra stabile resta obbligatoria.
export function wizardEscape() {
  const w = wizard;
  if (!w || w.escaped || w.running || w.timeouts < WIZARD_DEFAULTS.escapeAfter) return;
  const go = confirm('Continue with a looser check? Use this only if your stick never stops at the same point. '
    + 'Keep your hands off the sticks: the result may be less precise.');
  if (!go) return;
  w.escaped = true;
  markRun(w.trace, MARK.G_ESCAPE, w.step);
  $('btn-wizard-escape').classList.add('hidden');
  log('Guided calibration: rest-point check loosened at the user’s request (stick does not rest still).');
  const note = 'Rest check loosened. <b>Let go of both sticks</b>, then press <b>Continue</b>.';
  if (w.phase === 'corner') wizardShowCorner(w.corner, note);
  else $('wizard-msg').innerHTML = note;
}

// Un passo che non riesce (angolo irraggiungibile, stick che non torna al
// riposo, riferimento fuori portata) non deve intrappolare l'utente. Non
// mandiamo calibEnd con campioni mancanti: lasciamo la sessione aperta,
// blocchiamo altri comandi e chiediamo uno spegnimento vero del controller,
// con il riavvio a un click nel pannello dell'esito.
function stopWizard() {
  const w = wizard;
  if (!w || w.running || !wizardStopOffered(w)) return;
  if (!confirm('Stop this calibration? Nothing from it will be committed, but the controller stays mid-calibration until it is turned off: restart it (or hold PS for 10 s) before calibrating or saving again.')) return;
  const why = w.cornerMissesAtStep >= 2 && w.timeoutsAtStep === 0 ? 'corner'
    : w.stuck ? 'stuck' : w.lastWhy === 'far' ? 'far' : 'rest';
  w.interrupted = true;
  w.tracker = null;
  w.reported = true;
  markRun(w.trace, MARK.G_STOP, w.step);
  markPowerCycle(w.controller, w.key);
  // v2: stesso evento di prima (`error`, sessione aperta); il contratto non
  // ha un esito "stopped" e cambiarlo richiede la copia nel servizio.
  emitCalibV2(ctx => buildGuidedEvent(ctx, {
    outcome: 'error', committed: !!w.committed, needsPowerCycle: true,
    step: w.step, before: w.before, after: null, timeouts: w.timeouts,
    escaped: w.escaped, durMs: performance.now() - w.startedAt,
  }), { device: w.device, controller: w.controller, epoch: w.op?.epoch, trace: w.trace });
  endTrace(w.trace);
  recordEvent('wizard', { done: false, step: w.step, before: w.before ?? null,
    samples: w.samples, timeouts: w.timeouts, cornerMisses: w.cornerMisses,
    escaped: w.escaped, aborted: why === 'corner' ? 'corner-unreachable' : 'stopped', stopWhy: why });
  noteWizardFarFailure(w, { stuck: why === 'stuck' });
  ops.endOp(w.op);
  wizard = null;
  closeModal('modal-wizard');
  showOutcome(guidedOutcomeView({ before: w.before, committed: !!w.committed, leftOpen: true,
    stopped: { why, step: w.step } }, { nvStatus: lastNvStatus }));
}

export function openWizard() {
  if (!ds5 || ops.busy || blockedForPowerCycle()) return;
  cancelDriftTest();
  wizard = {
    phase: 'intro', step: 0, corner: 0,
    op: null, controller: null, before: null, ref: null, tol: null, tracker: null,
    samples: 0, timeouts: 0, timeoutsAtStep: 0, cornerMisses: 0, cornerMissesAtStep: 0, lastWhy: null, stuck: false,
    escaped: false, committed: false, sessionOpen: false, guard: null, farPending: false, quickPending: false,
    running: false, reported: false, beginSent: false, startedAt: null, device: null, trace: null,
  };
  lastWizardComparison = null;
  wizardForceNext = false;
  wizardFarForceNext = false;
  wizardQuickForceNext = false;
  wizardResetButtons();
  wizardSetDots(0);
  wizardHideLive();
  $('wizard-diagram').classList.add('hidden');
  $('btn-wizard-escape').classList.add('hidden');
  $('wizard-msg').innerHTML = 'Keep this page open and the controller connected. <b>Stop</b> ends it without applying a partial calibration; the controller then needs a restart.';
  $('btn-wizard-next').textContent = 'Start';
  $('btn-wizard-cancel').classList.remove('hidden');
  $('btn-wizard-cancel').textContent = 'Cancel';
  resetHandsOff();
  openModal('modal-wizard');
}

export function cancelWizard() {
  if (wizard?.phase === 'corner' || wizard?.phase === 'ref') stopWizard();
  else if (wizard?.quickPending) {
    // "Run Quick instead": il wizard non ha mandato nulla (op già chiusa).
    closeModal('modal-wizard');
    $('btn-quick').click();
  } else closeModal('modal-wizard');
}
