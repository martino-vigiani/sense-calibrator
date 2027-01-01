// Il test drift: raccoglie, giudica e ricorda l'ultimo risultato. Le misure
// sono in js/calib/measure.js, i testi in js/ui/outcome.js.

import { formatOffset } from '../calib/lattice.js';
import {
  analyzeDrift, DRIFT_MAX_RETRIES, DRIFT_MIN_STABLE, DRIFT_SETTLE_SAMPLES, DRIFT_TEST_MS, DRIFT_WINDOW,
  extractStableSamples, summarizeResult, verdictFor,
} from '../calib/measure.js';
import { MAX_REPORT_GAP_MS } from '../calib/sampling.js';
import { MARK } from '../trace/marks.js';
import { driftMessage, rangeRecheckView } from '../ui/outcome.js';
import { diagNote } from './diag-log.js';
import { offerDiagIfDriftedBack } from './diag-panel.js';
import { $, log } from './dom.js';
import { showOutcome } from './outcome-panel.js';
import { commitSeq, unsaved } from './save-step.js';
import { ds5, ops } from './session.js';
import { lastStickReportAt, sticks } from './sticks.js';
import { recordEvent } from './telemetry.js';
import { markTrace } from './traces.js';
import { currentWriteLock, dropRangeRecheck, rangeRecheck } from './write-lock.js';

export let driftTest = null;

// Il completamento del test è guidato dagli input report HID (driftSample),
// non da rAF: Chrome sospende rAF nelle tab nascoste mentre i report continuano
// ad arrivare, e il "test da 3 s" finiva per analizzare minuti di campioni.
// rAF resta solo per la barra e per il caso "nessun report" (controller muto).
const DRIFT_EXPECTED_SAMPLES = Math.round(DRIFT_TEST_MS / 4); // ~250 Hz
const DRIFT_SAMPLE_CAP = 3 * DRIFT_EXPECTED_SAMPLES;
const DRIFT_NO_DATA_GRACE_MS = 1000;
let driftRaf = 0;

function stopDriftLoop() {
  if (driftRaf) cancelAnimationFrame(driftRaf);
  driftRaf = 0;
}

// Teardown: niente sopravvive al controller che ha prodotto il risultato.
export function forgetDrift() {
  stopDriftLoop();
  driftTest = null;
  lastDriftResult = null;
}

export function cancelDriftTest() {
  if (!driftTest) return;
  markTrace(ds5, MARK.DRIFT_END, 0, 1);
  stopDriftLoop();
  driftTest = null;
  $('drift-card').dataset.state = 'idle';
  $('drift-progress').classList.add('hidden');
  $('drift-status').textContent = 'Waiting…';
}

export function startDriftTest(auto = false) {
  if (!ds5 || ops.busy) return;
  // Un test già in corso (doppio "Run again", timer automatico) si annulla:
  // due catene rAF sullo stesso `driftTest` sono il difetto di prima.
  cancelDriftTest();
  driftTest = {
    samples: [],
    lastReportAt: null,
    firstReportAt: null,
    deadline: performance.now() + DRIFT_TEST_MS,
    retries: 0,
    gapRetries: 0,
    auto,
  };
  markTrace(ds5, MARK.DRIFT_START, auto ? 1 : 0);
  const card = $('drift-card');
  card.dataset.state = 'testing';
  $('drift-status').textContent = 'Test running: don’t touch the sticks…';
  $('drift-progress').classList.remove('hidden');
  $('verdict-l').classList.add('hidden');
  $('verdict-r').classList.add('hidden');
  driftRaf = requestAnimationFrame(driftTick);
}

export function driftSample() {
  const test = driftTest;
  if (!test) return;
  const now = lastStickReportAt ?? performance.now();
  if (test.lastReportAt !== null && now - test.lastReportAt > MAX_REPORT_GAP_MS) {
    // Dopo un buco il test non può unire due tratti separati come se fossero
    // tre secondi continui di letture. Una singola lacuna riavvia la finestra.
    if (++test.gapRetries > DRIFT_MAX_RETRIES) {
      finishDriftTest(null);
      $('drift-status').textContent = 'Interrupted: stick readings stopped repeatedly. Check the USB connection and run the test again.';
      return;
    }
    test.samples = [];
    test.firstReportAt = null;
    test.deadline = performance.now() + DRIFT_TEST_MS;
    $('drift-status').textContent = 'Readings paused. Retrying the measurement…';
  }
  if (test.firstReportAt === null) test.firstReportAt = now;
  test.lastReportAt = now;
  if (test.samples.length < DRIFT_SAMPLE_CAP) test.samples.push({ ...sticks });
  // Tetto a 3× il previsto: con un controller più veloce del previsto il test
  // si chiude prima, ma memoria e calcolo restano limitati in ogni caso.
  if (now >= test.deadline) evaluateDriftTest();
}

// Solo barra di avanzamento e guardia "nessun dato": la fine del test arriva
// dal primo report dopo la scadenza.
function driftTick() {
  driftRaf = 0;
  if (!driftTest) return;
  const now = performance.now();
  const remaining = Math.max(0, driftTest.deadline - now);
  const pct = 100 - (remaining / DRIFT_TEST_MS) * 100;
  $('drift-progress').querySelector('i').style.width = pct + '%';
  if (now >= driftTest.deadline + DRIFT_NO_DATA_GRACE_MS) {
    // nessun input report oltre la scadenza: il controller è muto
    evaluateDriftTest();
    return;
  }
  driftRaf = requestAnimationFrame(driftTick);
}

function evaluateDriftTest() {
  if (driftTest.samples.length <= 50 || driftTest.firstReportAt === null
    || driftTest.lastReportAt - driftTest.firstReportAt < DRIFT_TEST_MS - MAX_REPORT_GAP_MS
    || performance.now() - driftTest.lastReportAt > MAX_REPORT_GAP_MS) {
    // Una lettura vecchia non è "No data": qualcosa è arrivato, ma non per
    // la durata promessa. Distinguiamo i due casi nel testo del risultato.
    const hadReports = driftTest.lastReportAt !== null;
    finishDriftTest(null);
    $('drift-status').textContent = hadReports
      ? 'Interrupted: stick readings stopped or arrived too late. Check the USB connection and run the test again.'
      : 'No data from the controller. Check the USB connection.';
    return;
  }

  // scarta l'assestamento iniziale (presa della mano che si stacca, ecc.)
  const usable = driftTest.samples.length > DRIFT_SETTLE_SAMPLES + 100
    ? driftTest.samples.slice(DRIFT_SETTLE_SAMPLES)
    : driftTest.samples;

  // Finestra di DRIFT_WINDOW campioni esatti (prima erano 31).
  const { stable, fraction } = extractStableSamples(usable, DRIFT_WINDOW);

  if (fraction < DRIFT_MIN_STABLE) {
    if (driftTest.retries < DRIFT_MAX_RETRIES) {
      driftTest.retries += 1;
      driftTest.samples = [];
      driftTest.firstReportAt = null;
      driftTest.lastReportAt = null;
      driftTest.deadline = performance.now() + DRIFT_TEST_MS;
      $('drift-status').textContent = 'Movement detected. Retrying: don’t touch the sticks…';
      if (!driftRaf) driftRaf = requestAnimationFrame(driftTick);
      return;
    }
    // Segnale in movimento continuo anche dopo i tentativi: diagnosi, non errore.
    const result = analyzeDrift(usable);
    result.unstable = true;
    finishDriftTest(result);
    return;
  }

  finishDriftTest(analyzeDrift(stable.length > 50 ? stable : usable));
}

export let lastDriftResult = null;
// Numero del commit (setUnsaved(true)) dopo cui è stato misurato
// lastDriftResult: il "prima" del ricontrollo post-range vale solo se nessuna
// calibrazione è arrivata dopo il test.
export let lastDriftCommit = -1;
// Controller su cui è stato misurato lastDriftResult (teardown lo azzera già;
// qui lo si dice esplicitamente per freshDriftResult).
let lastDriftController = null;
// Il test drift vale per Quick (raggio, rotta) solo se misurato DOPO l'ultimo
// commit e sullo stesso controller: dopo una calibrazione il centro è cambiato
// e un "fermo dentro il raggio" di prima non dice più nulla.
export function freshDriftResult(controller = ds5) {
  return lastDriftResult && lastDriftCommit === commitSeq && lastDriftController === controller && controller
    ? lastDriftResult : null;
}

function resolveRangeRecheck(result) {
  const pending = rangeRecheck;
  dropRangeRecheck();
  if (pending.controller !== ds5 || pending.commit !== commitSeq) return;
  const after = summarizeResult(result);
  const view = rangeRecheckView({ before: pending.before, after });
  // Solo nella cronologia locale: il contratto v2 non cambia in questo ramo.
  recordEvent('range-recheck', { before: pending.before, after, verdict: view.verdict, moved: view.moved });
  log(view.verdict === 'centered'
    ? 'Center checked after the range calibration: within 1 step.'
    : `Center off after the range calibration (worst stick ${formatOffset(view.center.worst)}).`);
  showOutcome(view);
}

// Segno esplicito e meno tipografico (−, non -): +0.0% e −0.0% restano
// distinguibili, e lo screen reader legge "meno".
const signedPct = v => `${v < 0 ? '−' : '+'}${Math.abs(v).toFixed(1)}%`;

function finishDriftTest(result) {
  const auto = driftTest?.auto === true;
  markTrace(ds5, MARK.DRIFT_END, result && result.unstable !== true ? 1 : 0, result ? 0 : 1);
  stopDriftLoop();
  driftTest = null;
  const card = $('drift-card');
  card.dataset.state = 'idle';
  $('drift-progress').classList.add('hidden');
  if (!result) return;

  const prev = lastDriftResult;
  lastDriftResult = result;
  lastDriftCommit = commitSeq;
  lastDriftController = ds5;

  for (const [side, el] of [['left', 'verdict-l'], ['right', 'verdict-r']]) {
    const r = result[side];
    // `unstable` è del risultato intero: passato allo stick, il badge diventa
    // "Moving" invece di una percentuale calcolata su campioni in movimento.
    const v = verdictFor({ ...r, unstable: result.unstable === true });
    const badge = $(el);
    badge.className = `verdict ${v.cls}`;
    badge.textContent = v.label;
    // Dettaglio come testo visibile, non `title`: tastiera e touch non
    // raggiungono un tooltip. Il CSS lo nasconde insieme al badge.
    $(`${el}-detail`).textContent = `x ${signedPct(r.x * 100)} · y ${signedPct(r.y * 100)} · noise ${r.noise.toFixed(1)}%`;
    badge.classList.remove('hidden');
  }

  const worst = Math.max(result.left.offset, result.right.offset);
  recordEvent('drift', {
    auto,
    res: summarizeResult(result),
    worst: +worst.toFixed(2),
    unstable: result.unstable === true,
  });
  // Prima del messaggio: il suo invito a salvare legge il blocco di Write che
  // il ricontrollo può cambiare.
  if (rangeRecheck && result.unstable !== true) resolveRangeRecheck(result);
  diagNote('drift', { auto, res: summarizeResult(result), unstable: result.unstable === true });
  offerDiagIfDriftedBack({ worst, unstable: result.unstable === true });
  // Testo e instradamento dal livello peggiore (js/ui/outcome.js): ≥15% →
  // Guided, Pinned → Range e ricontrollo del centro, rumore → "il rumore resta".
  $('drift-status').textContent = driftMessage(result, { previous: prev, unsaved, writeLock: currentWriteLock().mode }).text;
}
