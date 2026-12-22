// La calibrazione rapida vista dall'utente. L'algoritmo è runQuick
// (js/calib/quick.js); qui restano l'operazione in corso, il modale, i
// messaggi, l'esito, la telemetria e lo stato non salvato.

import { formatOffset, GUIDED_ONLY_MIN, WITHIN_ONE_STEP_MAX } from '../calib/lattice.js';
import { hasLeftXSignature } from '../calib/quick-policy.js';
import { runQuick, stablePassXY } from '../calib/quick.js';
import { buildQuickEvent } from '../telemetry-v2.js';
import {
  driftRestedInside, LEFT_X_CAPPED_NOTE, outcomeLogLine, quickEntryRoute, quickOutcomeView, quickPreflightCheckRoute,
  quickPreflightRoute,
} from '../ui/outcome.js';
import { emitCalibV2 } from './calib-events.js';
import {
  clearQuickPreflightFailures, countQuickPreflightFailure, leftXCapped, noteLeftXSignature, takeLeftXNote,
  withLeftXNote,
} from './controller-history.js';
import { withFirmwareLine } from './device-card.js';
import { diagNote } from './diag-log.js';
import { $, esc, log, setLive, sleep, toast } from './dom.js';
import { cancelDriftTest, freshDriftResult, lastDriftResult, startDriftTest } from './drift-test.js';
import { holdKnownBy, resetHandsOff } from './hands-off.js';
import { closeModal, openModal } from './modals.js';
import { calibrationAllowed, lastNvStatus } from './nv.js';
import { clearOutcome, showOutcome } from './outcome-panel.js';
import { blockedForPowerCycle, markPowerCycle, powerCycle } from './power-cycle.js';
import { markTabUnsaved, setUnsaved, unsavedOnExitMessage } from './save-step.js';
import { currentDevice, deviceKey, ds5, ops } from './session.js';
import { pageClock, stickSource } from './sticks.js';
import { syncBusyTitle } from './tab-title.js';
import { recordSessionOnce } from './telemetry.js';
import { rememberCenterResult } from './write-lock.js';

let quickPreflightBlocked = false;
// Partenza già centrata: il prossimo "Calibrate anyway" passa force a runQuick.
let quickForceNext = false;

// Recupero opt-in dopo un esito catastrofico (C0-10): una sola passata, con
// force, e comunque dietro la tenuta entro il 15% di runQuick.
let quickRecoveryNext = false;
// Durante uno stallo (WS1) Cancel non chiude il modale: chiede a runQuick di
// abbandonare la passata senza calibEnd. Fuori dallo stallo è ignorato.
let quickStallCancelable = false;
let quickCancelRequested = false;

const QUICK_INTRO = 'Rest the controller on a stable surface and <b>don’t touch the sticks</b>.';
// Dopo una preflight fallita con uno stick che riposa oltre il raggio di Quick
// o al bordo (ultimo test drift): il bottone principale apre Guided o Range.
let quickRouteNext = null;
const ROUTE_BUTTONS = { guided: 'btn-wizard', range: 'btn-range', quick: 'btn-quick' };
// Rotta come azione primaria (Guided o Range) e Quick come secondaria. Nessun
// comando: il bottone primario apre l'altra procedura, "Try Quick anyway"
// lancia runQuick esattamente come "Calibrate now".
function offerQuickRoute(action) {
  quickRouteNext = action.id;
  $('btn-quick-go').textContent = action.label;
  $('btn-quick-alt').textContent = 'Try Quick anyway';
  $('btn-quick-alt').classList.remove('hidden');
}

function resetQuickModal() {
  quickForceNext = false;
  quickRouteNext = null;
  $('btn-quick-alt').classList.add('hidden');
  $('btn-quick-alt').disabled = false;
  quickRecoveryNext = false;
  $('btn-quick-go').textContent = 'Calibrate now';
  $('btn-quick-go').className = 'btn btn-primary';
  $('btn-quick-cancel').textContent = 'Cancel';
  $('btn-quick-cancel').className = 'btn btn-ghost';
  $('btn-quick-cancel').removeAttribute('data-autofocus');
  // Un ciclo orfano (controller staccato a metà) esce senza riabilitare i
  // bottoni: solo l'op corrente può farlo, e teardown non lo fa. Senza
  // un'operazione in corso il modale riparte dallo stato iniziale; con un'op
  // corrente (busy) qui non si tocca nulla.
  if (!ops.busy) {
    $('btn-quick-go').disabled = false;
    $('btn-quick-cancel').disabled = false;
    $('quick-bar').style.width = '0%';
  }
}

// Partenza già centrata: "Close" è l'azione principale, "Calibrate anyway" la
// secondaria. Una passata da un pavimento può solo restare o peggiorare.
function offerCalibrateAnyway() {
  quickForceNext = true;
  $('btn-quick-go').textContent = 'Calibrate anyway';
  $('btn-quick-go').className = 'btn btn-secondary';
  $('btn-quick-cancel').textContent = 'Close';
  $('btn-quick-cancel').className = 'btn btn-primary';
  $('btn-quick-cancel').setAttribute('data-autofocus', '');
}

// Vero dalle fasi held/stalled/unstable (e dal preflight fallito) fino al
// prossimo segno che gli stick sono stati lasciati (pass, resumed, verify,
// next, un campione preso).
let quickHoldKnown = false;
holdKnownBy('modal-quick', () => quickHoldKnown);

function openQuickModal() {
  quickHoldKnown = false;
  resetHandsOff();
  openModal('modal-quick');
}

export function openQuick() {
  // calibrationAllowed: NVS sbloccata / controller avvelenato / firmware vecchio
  // (WS4). blockedForPowerCycle: sessione lasciata aperta da uno stallo (WS1).
  if (!calibrationAllowed() || blockedForPowerCycle()) return;
  resetQuickModal();
  $('quick-msg').innerHTML = QUICK_INTRO;
  // Test drift fresco che mette già uno stick oltre il raggio di Quick o al
  // bordo: la rotta è l'azione primaria, Quick la secondaria. Nessun comando.
  const entry = quickEntryRoute(lastDriftResult, !!freshDriftResult());
  if (entry) {
    offerQuickRoute(entry.action);
    $('quick-msg').innerHTML = `<b>${esc(entry.text)}</b> If someone was touching the sticks during the drift test, use Try Quick anyway.`;
  }
  // Firma X sinistra già vista: detto una volta, all'apertura, prima di ogni
  // comando (l'intro non viene riscritta finché la corsa non parte). La nota
  // completa se nessun pannello l'ha ancora mostrata.
  if (leftXCapped(deviceKey)) $('quick-msg').innerHTML += ` ${takeLeftXNote(deviceKey) ?? LEFT_X_CAPPED_NOTE}`;
  openQuickModal();
}

export function openQuickRecovery() {
  if (!calibrationAllowed() || blockedForPowerCycle()) return;
  resetQuickModal();
  quickRecoveryNext = true;
  $('btn-quick-go').textContent = 'Run one pass';
  $('quick-msg').innerHTML = 'One recovery pass, with the same safety checks. <b>Only try it with both sticks fully released</b> and the controller resting on a table.';
  openQuickModal();
}

// Teardown: un tentativo bloccato non riprende il test drift di un altro controller.
export function forgetQuick() { quickPreflightBlocked = false; }

export function cancelQuickCalibration() {
  if (ops.busy) {
    if (quickStallCancelable) {
      quickCancelRequested = true;
      $('btn-quick-cancel').disabled = true;
    }
    return;
  }
  closeModal('modal-quick');
  const resume = quickPreflightBlocked || quickForceNext;
  quickPreflightBlocked = false;
  resetQuickModal();
  $('quick-msg').innerHTML = QUICK_INTRO;
  if (resume) startDriftTest();
}

// Messaggi del modale Quick per ogni fase di runQuick (js/calib/quick.js).
// Accanto c'è il misuratore "mani lontane" (js/ui/hands-off.js), che reagisce
// in tempo reale; questi testi dicono cosa sta facendo l'algoritmo.
function quickProgressHtml({ phase, pass, worst, side, offset }) {
  if (phase === 'preflight') return 'Release both sticks. Waiting for centered, stable readings…';
  if (phase === 'settled') return 'Readings are still and centered. Measuring the starting point… <b>Don’t touch the sticks.</b>';
  if (phase === 'off-center') return `The ${side === 'right' ? 'right' : 'left'} stick is still but reads ${formatOffset(offset)} from center. <b>If you’re touching it, let go.</b> Quick only starts within ${GUIDED_ONLY_MIN}%.`;
  if (phase === 'noisy') return 'The readings are jumping around. <b>Let go of both sticks</b> and keep the controller flat on the table. If nobody is touching them, repeat the test to check the signal at rest.';
  if (phase === 'held') return 'Hold detected: <b>let go of the sticks.</b> A held stick would be saved as the new center.';
  if (phase === 'pass' || phase === 'resumed') return `Pass ${pass}: calibrating. <b>Don’t touch the sticks.</b>`;
  if (phase === 'unstable') return `Pass ${pass}: unstable signal. <b>Don’t touch the sticks.</b>`;
  if (phase === 'stalled') return `Pass ${pass} is not settling. <b>Let go of both sticks</b>, or cancel.`;
  if (phase === 'verify') return `Pass ${pass}: verifying…`;
  if (phase === 'next') return worst === null
    ? 'The result could not be verified, running another pass…'
    : `Residual offset ${formatOffset(worst)}, running another pass…`;
  return null;
}

// UI della calibrazione rapida: l'algoritmo è runQuick (js/calib/quick.js),
// qui restano `busy`, modale, messaggi, toast, telemetria e stato non salvato.
export async function quickCalibrate({ anyway = false } = {}) {
  if (!ds5 || ops.busy || blockedForPowerCycle()) return;
  if (quickRouteNext && !anyway) {
    const route = quickRouteNext;
    resetQuickModal();
    closeModal('modal-quick');
    $(ROUTE_BUTTONS[route]).click();
    return;
  }
  // Il controller catturato è l'UNICO bersaglio dei comandi: dopo un replug a
  // metà passata il ciclo non deve pilotare il controller nuovo (prima usava
  // il `ds5` globale). runQuick controlla isCurrent() dopo ogni await.
  const controller = ds5;
  // Chiave del controller per il blocco "sessione aperta": deve seguirlo anche
  // se si stacca mentre la passata è in volo (teardown azzera deviceKey).
  const controllerKey = deviceKey;
  const recovery = quickRecoveryNext;
  const force = quickForceNext || recovery;
  // Firma X sinistra già vista su questo controller: una passata sola.
  const capped = leftXCapped(controllerKey);
  // Test drift solo se fresco (dopo l'ultimo commit, stesso controller).
  const drift = freshDriftResult(controller);
  cancelDriftTest();
  const op = ops.beginOp();
  diagNote('start', { op: 'quick' });
  clearOutcome();
  const bar = $('quick-bar');
  quickPreflightBlocked = false;
  resetQuickModal();
  quickStallCancelable = false;
  quickCancelRequested = false;
  quickHoldKnown = false;
  const msg = $('quick-msg');
  $('btn-quick-go').disabled = true;
  $('btn-quick-cancel').disabled = true;
  $('btn-quick-alt').disabled = true;
  let blockedMessage = null;
  let run = null;
  const startedAt = performance.now();
  const quickDevice = currentDevice();
  const quickStart = recovery ? 'recovery' : force ? 'forced' : 'normal';
  // Evento v2 della corsa, una volta sola come l'evento locale (stessa
  // WeakSet): `outcome` è quello di runQuick, o 'error' per un errore della
  // pagina dopo di lei.
  const reportedV2 = new WeakSet();
  const recordQuickV2 = (session, outcome, committed, needsPowerCycle) => {
    if (!session || reportedV2.has(session)) return;
    reportedV2.add(session);
    emitCalibV2(ctx => buildQuickEvent(ctx, {
      session, outcome, start: quickStart, committed, needsPowerCycle, durMs: performance.now() - startedAt,
    }), { device: quickDevice, controller, epoch: op.epoch });
  };
  // Vero appena la pagina ha alzato `unsaved` per un commit di QUESTA corsa
  // (evento 'committed' di runQuick): il teardown di uno scollegamento
  // successivo lo vede e avvisa da solo.
  let committedShown = false;
  // Segno di sessione in volo di QUESTA corsa (openSessionGuard).
  let guard = null;
  const fail = (session, error, committed, needsPowerCycle = false) => {
    // Sessione lasciata aperta a metà passata: il controller va spento prima di
    // qualunque altro comando, come dopo uno stallo (il prossimo calibBegin
    // sarebbe rifiutato e la riparazione committerebbe il parziale).
    // Anche da un ciclo orfano: il blocco segue il controller, non la UI.
    if (needsPowerCycle) markPowerCycle(controller, controllerKey);
    recordQuickV2(session, 'error', committed, needsPowerCycle);
    if (!ops.isCurrent(op)) { recordSessionOnce(session); return; }
    ops.endOp(op);
    // La RAM del controller è cambiata se una passata precedente ha già chiuso
    // con calibEnd (un errore alla passata 2 non la annulla), oppure se la
    // riparazione di calibBegin ha committato prima che la calibrazione partisse.
    // Una sessione solo aperta non ha cambiato la RAM: niente `unsaved`, ma
    // Write e ogni comando restano bloccati (showOutcome → updateWriteLock).
    if (committed) setUnsaved(true);
    session.aborted = 'error';
    session.err = String(error.message || error).slice(0, 120);
    recordSessionOnce(session);
    closeModal('modal-quick');
    // Avvio rifiutato (sessione lasciata aperta, nessuna passata): su una
    // combinazione scheda + firmware nota, la riga sull'aggiornamento.
    const failedStart = needsPowerCycle && !(session.passes?.length);
    showOutcome(withFirmwareLine(quickOutcomeView({ outcome: 'error', error, committed, needsPowerCycle, worst: null, session }, { nvStatus: lastNvStatus }), quickDevice, failedStart));
    log(`Quick calibration error: ${error.message}`);
  };
  try {
    run = await runQuick({
      controller,
      source: stickSource,
      clock: pageClock,
      isCurrent: () => ds5 === controller,
      isCancelled: () => quickCancelRequested,
      force,
      params: {
        ...(recovery || capped ? { maxPasses: 1 } : {}),
        // Il test drift ha visto entrambi gli stick fermi dentro il raggio: uno
        // stick fermo fuori raggio adesso è un pollice, e conviene aspettare
        // che si stacchi invece di fermarsi dopo 3 s (solo l'attesa cambia).
        ...(['left', 'right'].every(side => driftRestedInside(drift, side)) ? { preflightOffCenterMs: Infinity } : {}),
      },
      repairStaleSession: powerCycle.repairAllowed,
      onSession: state => {
        if (state === 'opening') guard = powerCycle.openGuard();
        else { powerCycle.releaseGuard(guard); guard = null; }
      },
      onProgress: event => {
        if (ops.isCurrent(op)) {
          if (event.phase === 'held' || event.phase === 'stalled' || event.phase === 'unstable') quickHoldKnown = true;
          // Fermo fuori raggio: il misuratore mostra il movimento che vede (nessuno).
          else if (event.bar !== undefined || ['pass', 'resumed', 'verify', 'next', 'off-center', 'settled'].includes(event.phase)) quickHoldKnown = false;
        }
        if (event.phase === 'committed') {
          // La RAM è appena cambiata (calibEnd, o riparazione di calibBegin):
          // `unsaved` si alza ORA, non a fine ciclo, così uno scollegamento
          // nella passata successiva trova lo stato giusto (avviso all'uscita,
          // segno della scheda). Un ciclo orfano segna almeno la scheda.
          if (ops.isCurrent(op) && ds5 === controller) {
            setUnsaved(true);
            committedShown = true;
          } else markTabUnsaved(true);
          return;
        }
        if (!ops.isCurrent(op)) return; // ciclo orfano: la UI è di un'altra operazione
        if (event.bar !== undefined) bar.style.width = event.bar + '%';
        if (event.phase === 'stalled' || event.phase === 'resumed') {
          quickStallCancelable = event.phase === 'stalled';
          $('btn-quick-cancel').disabled = !quickStallCancelable || quickCancelRequested;
        }
        // Durante lo stallo il prompt "lascia gli stick" resta visibile.
        if (quickStallCancelable && event.phase === 'unstable') return;
        const html = quickProgressHtml(event);
        if (html !== null) setLive(msg, html, { html: true });
      },
      log,
      meta: currentDevice(),
    });
    const { session, outcome } = run;
    // Firma X sinistra su una passata verificata e stabile (stablePassXY: una
    // lettura ≥15% tenuta come implausibile non conta). Un ciclo orfano non
    // registra nulla: la pagina ora è di un'altra operazione.
    const leftXSeen = stablePassXY(session).some(hasLeftXSignature);
    if (leftXSeen) {
      session.leftXSignature = true;
      if (ops.isCurrent(op)) noteLeftXSignature(controllerKey);
    }
    // Corsa limitata: resta fuori dal v1 (buildCalibrationUpload), riferimento
    // KPI delle corse a più passate.
    if (capped) session.leftXCap = true;
    // Una preflight passata (o un arresto prima dell'attesa) azzera il conto.
    if (outcome !== 'preflight') clearQuickPreflightFailures(controllerKey);
    // Tutti gli esiti tranne 'error', che passa da fail() con i suoi flag.
    if (outcome !== 'error') recordQuickV2(session, outcome, run.committed === true, run.needsPowerCycle === true);
    if (outcome === 'disconnected') {
      // Il teardown ha già chiuso i modali e avvisato: la UI ora può essere di
      // un altro controller, quindi qui si registra soltanto. Se però la RAM
      // del controller scollegato è cambiata senza che la pagina lo sapesse
      // (commit segnalato solo dall'errore), il segno della scheda e l'avviso
      // all'uscita mancano: li si dà qui. Che lo scollegamento la scarti è H11.
      recordSessionOnce(session);
      // Scollegato fra calibBegin e calibEnd: la sessione resta aperta nel
      // firmware anche dopo il ricollegamento (non è uno spegnimento).
      if (run.needsPowerCycle) markPowerCycle(controller, controllerKey);
      if (run.committed) {
        // Un commit orfano non ha un dopo verificato. Il blocco deve seguire
        // quel controller anche se teardown ha già azzerato deviceKey.
        rememberCenterResult(quickOutcomeView(run, { nvStatus: lastNvStatus }), controllerKey);
      }
      if (run.committed && !committedShown) {
        markTabUnsaved(true);
        toast(unsavedOnExitMessage(lastNvStatus), 10000);
      }
      log('Quick calibration interrupted: controller disconnected.');
      return;
    }
    if (outcome === 'already-centered') {
      recordSessionOnce(session);
      offerCalibrateAnyway();
      blockedMessage = 'Both sticks are already centered, at the measurement limit. <b>Nothing was sent to the controller.</b> Another pass can only keep them there or make them worse.';
      showOutcome(quickOutcomeView(run, { nvStatus: lastNvStatus }));
      return;
    }
    if (outcome === 'stalled') {
      recordSessionOnce(session);
      markPowerCycle(controller, controllerKey);
      if (run.committed) setUnsaved(true);
      closeModal('modal-quick');
      showOutcome(quickOutcomeView(run, { nvStatus: lastNvStatus }));
      log('Quick calibration abandoned mid-pass: controller needs a restart.');
      return;
    }
    if (outcome === 'preflight') {
      quickPreflightBlocked = true;
      recordSessionOnce(session);
      // Se l'ultimo test drift dice già che uno stick riposa oltre il raggio di
      // Quick (o al bordo), nessuno lo sta toccando: il testo lo dice per primo
      // e il bottone porta a Guided (Pinned: Range). Niente "Stick held": il
      // misuratore mostrerebbe una mano che non c'è.
      // Poi la causa vista dall'attesa stessa (run.preflight, vedi
      // createQuickPreflightProbe): fermo fuori raggio → Guided (Pinned: Range),
      // nessun report → cavo, movimento → "Release both sticks".
      const diag = run.preflight ?? {};
      const failures = ['moving', 'settled', 'off-center'].includes(diag.reason)
        ? countQuickPreflightFailure(controllerKey) : 0;
      const route = quickPreflightRoute(drift) ?? quickPreflightCheckRoute(diag, drift);
      if (route) {
        // Vicino al limite il consiglio è riprovare Quick lasciando gli stick:
        // Quick resta l'azione principale (il testo nomina Guided come seguito).
        if (ops.isCurrent(op) && !route.near) offerQuickRoute(route.action);
        blockedMessage = `Calibration has not started. <b>${esc(route.text)}</b> If someone was touching the sticks, release them and run the drift test again.`;
        log(`Quick calibration not started: ${route.text}`);
        return;
      }
      // Seconda preflight fallita sullo stesso controller: riprovare Quick
      // tale e quale non ha mai funzionato. Guided parte da dove riposa lo
      // stick; Quick resta come seconda scelta.
      // Non quando il test drift fresco dice che Guided non serve (entro un
      // passo: Guided risponderebbe "already centered" e rimanderebbe a Quick)
      // o che lo stick fuori raggio era un pollice (fermo dentro il raggio).
      const driftWorst = drift ? Math.max(drift.left?.offset ?? 0, drift.right?.offset ?? 0) : null;
      const guidedPointless = driftWorst !== null && driftWorst <= WITHIN_ONE_STEP_MAX;
      const thumb = diag.reason === 'off-center' && driftRestedInside(drift, diag.side);
      if (failures >= 2 && !guidedPointless && !thumb) {
        if (ops.isCurrent(op)) {
          offerQuickRoute({ id: 'guided', label: 'Guided calibration' });
          quickHoldKnown = false;
        }
        blockedMessage = 'Calibration has not started. <b>Quick couldn’t start twice; Guided works wherever the stick rests.</b> '
          + 'If someone was touching the sticks, release them and try Quick again.';
        log('Quick calibration not started twice on this controller: Guided offered first.');
        return;
      }
      if (diag.reason === 'no-input') {
        // Nessun report: nessuna mano da indicare al misuratore.
        if (ops.isCurrent(op)) quickHoldKnown = false;
        blockedMessage = 'Calibration has not started. <b>No readings arrived from the controller.</b> Check the USB cable and keep this tab in front, then try again.';
        log('Quick calibration not started: no stick readings from the controller.');
        return;
      }
      if (diag.reason === 'gaps') {
        // Report a singhiozzo: la finestra ferma non arriva mai, ma nulla dice
        // che ci sia una mano. Niente "Release both sticks" né "Stick held".
        if (ops.isCurrent(op)) quickHoldKnown = false;
        blockedMessage = 'Calibration has not started. <b>The controller’s readings kept pausing</b>, so the sticks could not be checked. '
          + 'Connect the cable directly to the computer, without a hub, keep this tab in front, then try again.';
        log('Quick calibration not started: stick readings kept pausing.');
        return;
      }
      // Il modale dice "Release both sticks": il misuratore non deve dire il
      // contrario. Con stick fermi e centrati (`settled`: l'arresto è un buco
      // nei report) non c'è nessuna tenuta da mostrare.
      if (ops.isCurrent(op)) quickHoldKnown = diag.reason !== 'settled';
      // Fermo fuori raggio su uno stick che il test drift ha visto centrato:
      // quasi certamente un pollice, e lo si dice con il dato.
      const heldStill = diag.reason === 'off-center' && driftRestedInside(drift, diag.side);
      blockedMessage = heldStill
        ? `Calibration has not started: the ${diag.side === 'right' ? 'right' : 'left'} stick was held still at ${esc(formatOffset(diag.offset))} from center, but the last drift test found it centered. <b>Release both sticks</b>, then try again.`
        : diag.reason === 'moving'
        ? 'Calibration has not started: the sticks didn’t stay still and centered. <b>Release both sticks</b> and leave the controller flat on a table, then try again. If nobody is touching them and this repeats, use guided calibration.'
        : 'Calibration has not started. <b>Release both sticks</b> and keep the controller still, then try again. Check the USB connection if readings have stopped. If a released stick stays far from center, use guided calibration.';
      log('Quick calibration not started: centered, stable stick readings are required.');
      return;
    }
    if (outcome === 'error') {
      fail(session, run.error, run.committed, run.needsPowerCycle === true);
      return;
    }
    recordSessionOnce(session);
    if (!ops.isCurrent(op)) return;

    bar.style.width = '100%';
    await sleep(300);
    if (!ops.isCurrent(op)) return;
    closeModal('modal-quick');
    setUnsaved(true);
    // Pannello persistente al posto del toast: a 15% o più non suona mai come
    // un successo e disabilita Write; il consiglio di spegnere il controller
    // compare solo con la NVS letta `locked` (C0-11).
    showOutcome(withLeftXNote(quickOutcomeView(run, { nvStatus: lastNvStatus }), controllerKey));
    log(outcomeLogLine(run));
    ops.endOp(op);
    startDriftTest();
  } catch (error) {
    // Solo errori della UI dopo runQuick (che non lancia): la sessione è già
    // chiusa e registrata, quindi `recordSessionOnce` non la duplica.
    fail(run?.session ?? { kind: 'quick' }, error, run?.committed === true);
  } finally {
    // Ciclo finito senza sessione aperta (avvio rifiutato con certezza, esito
    // normale): il segno provvisorio se ne va. Con una sessione aperta il
    // blocco è già stato segnato e il rilascio non fa nulla; se non lo fosse
    // (run.needsPowerCycle senza markPowerCycle) il segno resta, per prudenza.
    if (!run?.needsPowerCycle) powerCycle.releaseGuard(guard);
    quickStallCancelable = false;
    // Un ciclo orfano (controller scollegato e magari già sostituito) non tocca
    // né il flag busy né il modale dell'operazione nuova.
    if (ops.isCurrent(op)) {
      ops.endOp(op);
      $('btn-quick-go').disabled = false;
      $('btn-quick-cancel').disabled = false;
      $('btn-quick-alt').disabled = false;
      bar.style.width = '0%';
      msg.innerHTML = blockedMessage || QUICK_INTRO;
      if (quickForceNext && !$('modal-quick').classList.contains('hidden')) $('btn-quick-cancel').focus();
    }
    syncBusyTitle();
  }
}
