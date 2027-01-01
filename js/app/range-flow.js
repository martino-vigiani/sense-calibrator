// La calibrazione del range: introduzione, sessione HID, chiusura e giro di
// verifica. Copertura e requisiti sono in js/calib/range-coverage.js.

import { summarizeResult } from '../calib/measure.js';
import {
  CIRCULARITY_NORMAL, circularityRms, createRangeTracker, RANGE_DEFAULTS, rangeStatus,
} from '../calib/range-coverage.js';
import { rangeCompletion } from '../calib/range-diagnostics.js';
import { localize } from '../i18n.js';
import { buildRangeEvent } from '../telemetry-v2.js';
import { MARK } from '../trace/marks.js';
import { rangeOutcomeView, rangeStartFailedView, stickTier } from '../ui/outcome.js';
import { rangeProgress, rangeRequirementsHtml } from '../ui/range-progress.js';
import { emitCalibV2 } from './calib-events.js';
import { countRangeStartRefusal } from './controller-history.js';
import { withFirmwareLine } from './device-card.js';
import { diagNote } from './diag-log.js';
import { dialRangeL, dialRangeR } from './dials.js';
import { $, log, setLive, toast } from './dom.js';
import { cancelDriftTest, lastDriftCommit, lastDriftResult, startDriftTest } from './drift-test.js';
import { closeModal, openModal } from './modals.js';
import { lastNvStatus } from './nv.js';
import { clearOutcome, showOutcome } from './outcome-panel.js';
import { blockedForPowerCycle, markPowerCycle, powerCycle } from './power-cycle.js';
import { reapplyRangeWriteLock } from './previous-state.js';
import { commitSeq, setUnsaved } from './save-step.js';
import { currentDevice, deviceKey, ds5, ops } from './session.js';
import { sticks } from './sticks.js';
import { nameBusyTitle, syncBusyTitle } from './tab-title.js';
import { recordEvent } from './telemetry.js';
import { beginTrace, endTrace, endTraceLap, markRun } from './traces.js';
import {
  centerState, dropRangeRecheck, expectRangeRecheck, rangeLocks, restoreRangeWriteLock, setRangeWriteLock,
} from './write-lock.js';

let rangeSession = null; // { startTs, tracker, controller, op }
let rangeOpening = null; // begin inviato o in volo: anche un reload deve restare bloccato
let rangeClosing = null; // rangeEnd in volo: pagehide/stacco deve emettere subito una sola uscita
// Verifica dopo un rangeEnd riuscito: { tracker, result }. Nessun comando HID.
let rangeCheck = null;
nameBusyTitle(() => (rangeSession ? 'Range calibration running…' : 'Calibrating… don’t touch'));
const RANGE_MSG_HTML = $('range-msg').innerHTML;

// Un range in corso, o il suo giro di verifica: gli stick sono dell'utente.
export const rangeBusy = () => !!(rangeSession || rangeCheck);
export function feedRange() {
  rangeSession?.tracker.push(sticks);
  rangeCheck?.tracker.push(sticks);
}

// Stacco o uscita dalla pagina, in qualunque punto della sessione.
export function interruptRange({ now = false } = {}) {
  for (const session of [rangeOpening, rangeSession, rangeClosing]) reportAbandonedRange(session, { now });
}

// Teardown. `rangeClosing` lo chiude finishRange, che è ancora in attesa.
export function forgetRange() {
  rangeSession = null;
  rangeOpening = null;
  rangeCheck = null;
  rangeIntro = null;
}

function useRangeTracker(tracker) {
  dialRangeL.bins = tracker.left.bins;
  dialRangeR.bins = tracker.right.bins;
  dialRangeL.shortBins = [];
  dialRangeR.shortBins = [];
}

function resetRangeReadouts(hint) {
  $('range-bar').style.width = '0%';
  $('range-pct').textContent = 'Coverage 0%';
  $('range-minmax').innerHTML = '<span>LX</span><span>LY</span><span>RX</span><span>RY</span>';
  $('range-hint').textContent = hint;
  lastMinmax = -Infinity;
  lastRangeHint = -Infinity;
  const inCheck = !!rangeCheck;
  $('range-help').hidden = true;
  $('range-legend').hidden = inCheck;
  for (const side of ['l', 'r']) {
    $('range-requirements-' + side).hidden = inCheck;
    $('range-state-' + side).hidden = inCheck;
    $('range-areas-' + side).hidden = inCheck;
    $('range-areas-' + side).textContent = '';
    if (inCheck) $('dial-range-' + side).setAttribute('aria-label', `${side === 'l' ? 'Left' : 'Right'} stick range check`);
  }
  if (!inCheck && rangeSession?.tracker) renderRangeProgress(rangeProgress(rangeSession.tracker));
}

function renderRangeProgress(view) {
  for (const [side, stick, dial] of [['l', view.left, dialRangeL], ['r', view.right, dialRangeR]]) {
    setLive($('range-requirements-' + side), rangeRequirementsHtml(stick), { html: true });
    setLive($('range-state-' + side), stick.complete ? 'Complete' : 'In progress');
    setLive($('range-areas-' + side), stick.areasText);
    const canvas = $('dial-range-' + side);
    if (canvas.getAttribute('aria-label') !== localize(stick.dialLabel)) canvas.setAttribute('aria-label', stick.dialLabel);
    dial.shortBins = stick.shortBins;
  }
  setLive($('range-help'), view.help);
  if ($('range-help').hidden === !!view.help) $('range-help').hidden = !view.help;
}

// Passo introduttivo prima di rangeBegin (come Start nel wizard): a sessione
// aperta non c'è Cancel né Esc, e con zero movimento Done non si sblocca mai,
// quindi l'utente deve saperlo PRIMA che parta qualunque comando. Qui Cancel ed
// Esc chiudono senza aver inviato nulla. `rangeIntro` lega lo Start al
// controller su cui il modale è stato aperto.
let rangeIntro = null;
function setRangeIntro(on) {
  $('range-intro').classList.toggle('hidden', !on);
  $('range-msg').classList.toggle('hidden', on);
  $('range-live').classList.toggle('hidden', on);
  $('btn-range-cancel').classList.toggle('hidden', !on);
  $('btn-range-start').classList.toggle('hidden', !on);
  $('btn-range-done').classList.toggle('hidden', on);
  // Il fuoco iniziale va su Start nell'intro, sul pannello a sessione aperta.
  $('btn-range-start').toggleAttribute('data-autofocus', on);
}

// Uno stick incollato al bordo su un asse non raggiunge mai il lato opposto:
// il range non si completa e "Finish anyway" non si sblocca (minExtent).
// Finché H12 non dice cosa fa il range a uno stick così, lo si dice prima.
function knownPinned() {
  if (centerState?.pinned) return true;
  return !!lastDriftResult && ['left', 'right'].some(side => stickTier(lastDriftResult, side)?.id === 'pinned');
}

export function openRange() {
  if (!ds5 || ops.busy || blockedForPowerCycle()) return;
  cancelDriftTest();
  rangeCheck = null;
  rangeIntro = { controller: ds5 };
  const pinned = $('range-intro-pinned');
  pinned.textContent = knownPinned()
    ? 'An axis reads at the very edge, so this may be impossible to finish: turning the controller off would then be '
      + 'the only way out. If you are not sure, use Guided calibration instead.'
    : '';
  pinned.classList.toggle('hidden', !knownPinned());
  setRangeIntro(true);
  openModal('modal-range');
}

export function cancelRangeIntro() {
  if (!rangeIntro) return;
  rangeIntro = null;
  closeModal('modal-range');
}

function reportAbandonedRange(session, { now = false } = {}) {
  if (!session || session.reported) return;
  session.reported = true;
  // Il comando Begin può essere arrivato senza risposta. Nessun rangeEnd è
  // stato confermato: Write resta spento anche dopo lo scollegamento.
  setRangeWriteLock('error', session.key);
  const status = session.tracker ? rangeStatus(session.tracker, performance.now() - session.startTs) : null;
  emitCalibV2(ctx => buildRangeEvent(ctx, {
    outcome: 'error', committed: !!session.closing,
    coverage: [status?.left.coverage ?? 0, status?.right.coverage ?? 0],
    turns: [status?.left.turns ?? 0, status?.right.turns ?? 0],
    allEdges: status?.missingDirs.length === 0,
    completion: rangeCompletion(status, session.tracker?.params.minCoverage),
    durMs: performance.now() - session.startTs,
  }), { device: session.device, controller: session.controller, epoch: session.op.epoch, now, trace: session.trace });
  endTrace(session.trace);
  recordEvent('range', { aborted: 'disconnected', incomplete: true, committed: !!session.closing });
}

export async function startRange() {
  const intro = rangeIntro;
  if (!intro || !ds5 || ds5 !== intro.controller || ops.busy || blockedForPowerCycle()) return;
  rangeIntro = null;
  const controller = ds5;
  const op = ops.beginOp();
  const trace = beginTrace('range', controller);
  diagNote('start', { op: 'range' });
  const key = deviceKey;
  const previousLock = rangeLocks.locks.get(key);
  // Centro prima del range, per il ricontrollo: solo un test drift stabile
  // misurato dopo l'ultimo commit (stessa connessione: teardown lo azzera).
  const centerBefore = lastDriftResult && lastDriftResult.unstable !== true && lastDriftCommit === commitSeq
    ? summarizeResult(lastDriftResult) : null;
  dropRangeRecheck();
  const opening = { controller, op, key, startTs: performance.now(),
    device: currentDevice(),
    tracker: null, reported: false, centerBefore, trace };
  rangeOpening = opening;
  // Blocco prudenziale scritto prima del comando: una chiusura della pagina
  // durante rangeBegin non può dimenticare la sessione forse aperta.
  setRangeWriteLock('error', key);
  clearOutcome();
  $('btn-range-start').disabled = true;
  $('btn-range-cancel').disabled = true;
  try {
    await controller.rangeBegin();
  } catch (error) {
    ops.endOp(op);
    if (error.maybeReceived || opening.reported) reportAbandonedRange(opening);
    endTrace(trace);
    if (error.maybeReceived) {
      // Begin arrivato al firmware e non accettato (o senza risposta): come un
      // calibBegin rifiutato, un nuovo tentativo senza riavvio verrebbe
      // rifiutato di nuovo (telemetria v2: fino a 4 avvii falliti di fila
      // nella stessa visita). Il blocco di power-cycle ferma Range, Quick,
      // Guided e Write di QUESTO controller finché il riavvio non è provato.
      const refusals = countRangeStartRefusal(key);
      markPowerCycle(controller, key);
      if (rangeOpening === opening) rangeOpening = null;
      if (ds5 === controller) {
        closeModal('modal-range');
        log(`Range start failed: ${error.message}`);
        showOutcome(withFirmwareLine(rangeStartFailedView({ error, again: refusals > 1, clearedBy: powerCycle.clearedBy(key) }),
          currentDevice(), true));
      }
      return;
    }
    if (!opening.reported) {
      // Se il comando non è partito, ripristiniamo l'eventuale blocco
      // precedente; un nuovo tentativo fallito non sana un vecchio range.
      restoreRangeWriteLock(key, previousLock);
    }
    if (rangeOpening === opening) rangeOpening = null;
    if (ds5 === controller) {
      closeModal('modal-range');
      toast(`Failed to start range calibration: ${error.message}`, 5000);
    }
    return;
  } finally {
    $('btn-range-start').disabled = false;
    $('btn-range-cancel').disabled = false;
  }
  if (ds5 !== controller || opening.reported) {
    reportAbandonedRange(opening);
    if (rangeOpening === opening) rangeOpening = null;
    ops.endOp(op);
    return;
  }
  rangeOpening = null;
  rangeCheck = null;
  const tracker = createRangeTracker();
  useRangeTracker(tracker);
  rangeSession = { ...opening, startTs: performance.now(), tracker };
  $('range-msg').innerHTML = RANGE_MSG_HTML;
  const done = $('btn-range-done');
  done.disabled = true;
  done.textContent = 'Done';
  resetRangeReadouts('Extremes not reached yet');
  $('range-exit-hint').textContent = RANGE_EXIT_HINT_SESSION;
  setRangeIntro(false);
}

// Solo disegno: i settori del range sono alimentati da onInputReport.
export function drawRange(ts) {
  dialRangeL.push(sticks.lx, sticks.ly);
  dialRangeR.push(sticks.rx, sticks.ry);
  dialRangeL.draw();
  dialRangeR.draw();
  updateRangeUI(ts);
}

let lastMinmax = 0;
let lastRangeHint = -Infinity;
const RANGE_HINT_MIN_MS = 1000;
function updateRangeUI(ts) {
  if (rangeCheck) { updateRangeCheckUI(ts); return; }
  const st = rangeStatus(rangeSession.tracker, ts - rangeSession.startTs);
  const pct = Math.round(st.coverage * 100);
  $('range-pct').textContent = `Coverage ${pct}%`;
  $('range-bar').style.width = pct + '%';

  if (ts - lastMinmax > 120) {
    lastMinmax = ts;
    // La presentazione crea checklist e descrizioni: bastano gli stessi
    // 120 ms degli estremi; il gate Done continua a essere letto a ogni rAF.
    const view = rangeProgress(rangeSession.tracker, ts - rangeSession.startTs);
    renderRangeProgress(view);
    // Una direzione è "raggiunta" a 0.9 dell'escursione massima dello stesso
    // stick (range-coverage.js): con la vecchia calibrazione un bordo compresso
    // non arriva mai a ±1.0, ma conta che l'utente l'abbia spinto a fondo.
    const { left: L, right: R } = rangeSession.tracker;
    const ok = (s, d) => !s.missingDirs.includes(d);
    const f = v => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2);
    const span = (name, min, max, okMin, okMax) =>
      `<span>${name} <span class="${okMin ? 'edge-ok' : ''}">${f(min)}</span>…`
      + `<span class="${okMax ? 'edge-ok' : ''}">${f(max)}</span></span>`;
    $('range-minmax').innerHTML =
      span('LX', L.min.x, L.max.x, ok(st.left, 'left'), ok(st.left, 'right'))
      + span('LY', L.min.y, L.max.y, ok(st.left, 'up'), ok(st.left, 'down'))
      + span('RX', R.min.x, R.max.x, ok(st.right, 'left'), ok(st.right, 'right'))
      + span('RY', R.min.y, R.max.y, ok(st.right, 'up'), ok(st.right, 'down'));

    let hint;
    if (st.complete) hint = view.hint;
    else if (st.degenerate && ts - rangeSession.startTs >= RANGE_DEFAULTS.unlockMs) {
      // Nessuna chiusura con una direzione sotto metà corsa: il range salvato
      // sarebbe degenere. L'unica uscita senza scrivere è spegnere il controller.
      // Che lo spegnimento annulli il range è detto solo con la memoria
      // confermata `locked` (C0-11, H10 non ancora verificato).
      hint = 'Push each stick all the way to every edge before finishing. '
        + (lastNvStatus === 'locked'
          ? 'To leave without changes, turn the controller off (hold PS for 10 s).'
          : 'The only other way out is to turn the controller off (hold PS for 10 s).');
    } else hint = view.hint;
    // #range-hint è role="status": solo traguardi (rangeStatus conta giri
    // interi) e al massimo un cambio al secondo, salvo il completamento. Nel
    // primo giro le quattro direzioni arrivano a ~0.4 s l'una dall'altra: il
    // testo intermedio si fonde nel successivo invece di accodare annunci.
    const el = $('range-hint');
    if (el.textContent !== localize(hint) && (st.complete || ts - lastRangeHint >= RANGE_HINT_MIN_MS)) {
      lastRangeHint = ts;
      setLive(el, hint);
    }
  }

  const done = $('btn-range-done');
  // Solo se cambiano: ogni scrittura di `disabled`, anche identica, risveglia a
  // ogni frame l'osservatore del fuoco del modale (modals.js).
  if (done.disabled === st.canFinish) {
    done.disabled = !st.canFinish;
    if (st.canFinish && !rangeSession.couldFinish) {
      rangeSession.couldFinish = true;
      markRun(rangeSession.trace, MARK.R_CAN_FINISH, st.complete ? 1 : 2);
    }
  }
  setLive(done, st.finishAnyway ? 'Finish anyway' : 'Done');
}

export async function finishRange() {
  if (rangeCheck) { finishRangeCheck(); return; }
  if (!ds5 || !rangeSession || rangeSession.reported) return;
  const session = rangeSession;
  const { controller, op } = session;
  const st = rangeStatus(session.tracker, performance.now() - session.startTs);
  if (!st.canFinish) {
    toast('Rotate both sticks along the edge first: the range is not usable yet.', 5000);
    return;
  }
  let finishAnyway = false;
  if (!st.complete) {
    const what = `Still needed: ${st.missing.join(', ')}.`;
    // Con bordo e lati già raggiunti la corsa non diventa irraggiungibile: manca
    // solo rotazione, e il testo dice che bastano pochi secondi per chiudere bene.
    const why = st.rotationOnly
      ? 'Only rotation is missing: a few more seconds of turning would finish it properly. '
      : 'Part of the stick travel may become unreachable. ';
    const go = confirm(`The range calibration is incomplete. ${what} ${why}`
      + 'If you finish now, writing to memory stays disabled until you repeat the range calibration. Finish anyway?');
    if (!go || rangeSession !== session) return;
    finishAnyway = true;
  }
  // Campi solo locali: il payload v1 porta soltanto sessioni quick.
  const rangeStats = {
    covL: +st.left.coverage.toFixed(2),
    covR: +st.right.coverage.toFixed(2),
    allEdges: st.missingDirs.length === 0,
    turns: [+st.left.turns.toFixed(1), +st.right.turns.toFixed(1)],
    reversed: st.left.reversed && st.right.reversed,
    completion: rangeCompletion(st, session.tracker.params.minCoverage),
    finishAnyway,
    ms: Math.round(performance.now() - session.startTs),
  };
  markRun(session.trace, MARK.R_FINISH, finishAnyway ? 2 : 1);
  rangeSession = null;
  // Una chiusura partita e rimasta senza ACK può avere già cambiato la RAM.
  session.closing = true;
  rangeClosing = session;
  // Chiave del controller presa prima di ogni await: se si stacca durante il
  // rangeEnd, teardown azzera deviceKey, ma il blocco va comunque registrato
  // per QUESTO controller (è proprio il caso per cui esiste: un rangeEnd
  // incompleto o dall'esito ignoto seguito da un ricollegamento).
  const key = deviceKey;
  // Evento v2: anche per un range finito con il controller staccato durante il
  // rangeEnd (lì l'evento locale manca) e per l'errore.
  const rangeV2 = (outcome, committed) => {
    if (session.reported) return;
    session.reported = true;
    emitCalibV2(ctx => buildRangeEvent(ctx, {
      outcome, committed,
      coverage: [rangeStats.covL, rangeStats.covR], turns: rangeStats.turns, allEdges: rangeStats.allEdges,
      completion: rangeStats.completion,
      durMs: rangeStats.ms,
    }), { device: session.device, controller, epoch: op.epoch, trace: session.trace });
    if (committed) markRun(session.trace, MARK.COMMITTED);
    // Un range completo prosegue nel giro di verifica (finishRangeCheck).
    endTrace(session.trace, { lap: outcome === 'complete' && ds5 === controller });
  };
  // Il blocco si registra anche se il controller non c'è più; se nel frattempo
  // se n'è collegato un altro, gli si applica la stessa regola del
  // ricollegamento (decade solo con un seriale noto e diverso).
  const lockFor = reason => {
    setRangeWriteLock(reason, key);
    if (ds5 && ds5 !== controller) reapplyRangeWriteLock(deviceKey);
  };
  try {
    const { alreadyClosed } = await controller.rangeEnd();
    // Dopo pagehide o teardown l'esito è già stato registrato come ignoto;
    // una risposta tardiva può precisare il motivo del blocco, ma non
    // sbloccare Write né contare una seconda volta.
    if (session.reported) {
      if (alreadyClosed) lockFor('closed');
      else if (finishAnyway) lockFor('incomplete');
      return;
    }
    const gone = ds5 !== controller;
    // code 3: la sessione era già chiusa, questo rangeEnd non ha scritto nulla,
    // ma il range in RAM è ignoto.
    if (alreadyClosed) {
      rangeV2('already-closed', false);
      lockFor('closed');
      // Scollegato durante il rangeEnd: teardown ha già chiuso la UI.
      if (gone) return;
      recordEvent('range', { ...rangeStats, incomplete: finishAnyway, alreadyClosed });
      closeModal('modal-range');
      // Pannello persistente (WS5) al posto del toast.
      showOutcome(rangeOutcomeView({ alreadyClosed: true }));
      log('Range calibration already closed (code 3): nothing committed. Writing to memory disabled.');
      return;
    }
    if (finishAnyway) {
      rangeV2('incomplete', true);
      lockFor('incomplete');
      if (gone) return;
      recordEvent('range', { ...rangeStats, incomplete: finishAnyway, alreadyClosed });
      setUnsaved(true);
      closeModal('modal-range');
      showOutcome(rangeOutcomeView({ incomplete: true }));
      log('Range calibration finished incomplete: writing to memory disabled.');
      ops.endOp(op);
      startDriftTest();
      return;
    }
    rangeV2('complete', true);
    // Range completo ma controller già staccato: il blocco (se c'era) resta,
    // per prudenza; lo toglie solo un range completo visto a controller
    // collegato.
    if (gone) return;
    recordEvent('range', { ...rangeStats, incomplete: finishAnyway, alreadyClosed });
    setUnsaved(true);
    // Un range completo sostituisce in RAM quello incompleto: il blocco di
    // QUESTO controller decade (quelli sospesi di altri controller restano).
    setRangeWriteLock(null, key);
    // Il centro va rimisurato prima di salvare (H12): il test drift dopo il
    // passo di verifica lo risolve; fino ad allora Write chiede conferma.
    expectRangeRecheck({ controller, before: session.centerBefore ?? null, commit: commitSeq });
    showOutcome(rangeOutcomeView({ checking: true }));
    log('Range calibration complete.');
    ops.endOp(op);
    startRangeCheck(session.trace);
  } catch (error) {
    if (session.reported) return;
    const gone = ds5 !== controller;
    rangeV2('error', error.committed === true);
    // Un rangeEnd partito (o scaduto) può aver committato. Staccato durante
    // il rangeEnd, l'esito è ignoto comunque: blocco anche senza `committed`.
    lockFor('error');
    if (gone) return;
    if (error.committed) setUnsaved(true);
    closeModal('modal-range');
    showOutcome(rangeOutcomeView({ error, committed: error.committed === true, leftOpen: true }));
    log(`Range error: ${error.message}`);
  } finally {
    if (rangeClosing === session) rangeClosing = null;
    ops.endOp(op);
    syncBusyTitle();
  }
}

// Verifica del range appena applicato: un altro giro sul bordo, letto con la
// calibrazione nuova, dà l'errore di circolarità RMS sui 36 settori. Nessun
// comando al controller; poi il test drift, che ricontrolla il centro
// (rangeRecheck: il range potrebbe spostarlo, H12 non verificato).
// Riga fissa sotto la barra: durante la sessione dice che non c'è Cancel e
// che l'unica uscita è spegnere il controller. Nel controllo successivo è
// falsa due volte (c'è "Skip check", e spegnere ora butterebbe il range appena
// applicato), quindi si sostituisce e startRange la rimette.
const RANGE_EXIT_HINT_SESSION = 'There is no Cancel: to leave without finishing, turn the controller off (hold PS for 10 s).';
const RANGE_EXIT_HINT_CHECK = 'Nothing is sent to the controller now: rotate once to check, or press Skip check.';

function startRangeCheck(trace) {
  $('range-exit-hint').textContent = RANGE_EXIT_HINT_CHECK;
  const tracker = createRangeTracker();
  rangeCheck = { tracker, result: null, trace };
  markRun(trace, MARK.R_CHECK);
  useRangeTracker(tracker);
  $('range-msg').innerHTML = '<b>Range applied</b> (temporary until you write it to memory). Now check it: rotate '
    + 'both sticks once more along the edge. Nothing is sent to the controller during the check.';
  resetRangeReadouts('Rotate both sticks once around the edge');
  const done = $('btn-range-done');
  done.disabled = false;
  done.textContent = 'Skip check';
}

// Chiamata a ogni rAF. #range-hint è role="status": come il suggerimento della
// sessione range passa da setLive (scrive solo se il testo cambia) e da un
// cancello di un secondo, altrimenti la riga di circolarità verrebbe
// riannunciata a ogni tick mentre i numeri si muovono.
let lastCheckHint = 0;
function updateRangeCheckUI(ts = performance.now()) {
  const { tracker } = rangeCheck;
  const pct = Math.round(rangeStatus(tracker).coverage * 100);
  setLive($('range-pct'), `Coverage ${pct}%`);
  $('range-bar').style.width = pct + '%';
  const l = circularityRms(tracker.left);
  const r = circularityRms(tracker.right);
  if (l === null || r === null) return;
  rangeCheck.result = [+l.toFixed(1), +r.toFixed(1)];
  if (ts - lastCheckHint < RANGE_HINT_MIN_MS) return;
  lastCheckHint = ts;
  const { min, max } = CIRCULARITY_NORMAL;
  // Percentuali intere nella regione live: con i decimi il testo cambiava a
  // ogni tick mentre i settori si riempiono. Il dato preciso resta in
  // rangeCheck.result.
  setLive($('range-hint'), `Circularity error: L ${Math.round(l)}% · R ${Math.round(r)}% (about ${min}–${max}% is normal)`);
  setLive($('btn-range-done'), 'Run drift test');
}

function finishRangeCheck() {
  const check = rangeCheck;
  rangeCheck = null;
  markRun(check.trace, MARK.R_CHECK_END, check.result ? 1 : 0);
  endTraceLap(check.trace);
  recordEvent('range-check', { circ: check.result, skipped: check.result === null });
  if (check.result) log(`Range check: circularity error L ${check.result[0]}% · R ${check.result[1]}%.`);
  closeModal('modal-range');
  startDriftTest();
}
