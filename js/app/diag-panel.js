// La registrazione diagnostica vista dall'utente: pannello, avvio automatico,
// proposta d'invio, conferma e download. Il registro è in diag-log.js.

import { diagOfferReason, driftBackReason } from '../diag/offer.js';
import { diagnosticsContents, diagnosticsJson, uploadDiagnostics, validateDiagnostics } from '../diag/recorder.js';
import { diagChartLabel, diagChartSvg, landingRowsHtml, landingSummaryText, sendSummaryText } from '../diag/view.js';
import { forgetDiagRefs } from './calib-events.js';
import { diag, diagChanged, diagNote, restartDiagSeq } from './diag-log.js';
import { $, esc, log, setLive, toast } from './dom.js';
import { closeModal, openModal } from './modals.js';
import { reduceMotion } from './motion.js';
import { nvStatus } from './nv.js';
import { outcomeShown } from './outcome-panel.js';
import { powerCycleApplies } from './power-cycle.js';
import { unsaved } from './save-step.js';
import { deviceInfo, ds5 } from './session.js';
import { lastStickReportAt, sticks } from './sticks.js';
import { recordEvent } from './telemetry.js';

let diagStopTimer = null;
let diagRenderQueued = false;
let diagSentCode = null;
let diagSendReport = null; // il report mostrato nella conferma, quello che parte
let diagSending = false;
// Parte da sola alla connessione (solo in memoria, nulla esce) e riparte ogni
// 30 minuti, finché una proposta d'invio non la trattiene. Stop dal pannello la
// spegne per questo caricamento.
let diagAuto = false;
let diagAutoOff = false;
// La proposta d'invio: al più una per caricamento ({ reason, state }).
let diagOffer = null;
// L'ultima calibrazione centrata ({ controller, worst }): base per "tornato
// fuori centro".
let diagCentered = null;
const DIAG_ISSUE_URL = 'https://github.com/martino-vigiani/sense-calibrator/issues/new?template=bug-report.yml';

// Dagli input report, come ogni altra misura: tempo del report HID.
export function feedDiag() {
  if (!diag.active) return;
  const out = diag.push(sticks, lastStickReportAt ?? performance.now());
  if (out.stopped) diagStopped();
  else if (out.landings.length || out.row) scheduleDiagRender();
}

export function noteDiagDisconnect() {
  if (!diag.active) return;
  diagNote('disconnect');
  diag.gap();
}

// Il disegno al frame successivo, al più uno per frame (una riga di traccia al
// secondo e qualche rilascio): in una tab nascosta aspetta il ritorno.
function scheduleDiagRender() {
  if (diagRenderQueued || $('diag-panel').classList.contains('hidden')) return;
  diagRenderQueued = true;
  requestAnimationFrame(() => {
    diagRenderQueued = false;
    renderDiag();
  });
}

diagChanged.on(scheduleDiagRender);

function diagStatusText() {
  if (diag.active && diagAuto) return 'Recording automatically since you connected. It stays on this computer and starts over every 30 minutes.';
  if (diag.active) return 'Recording. It stops by itself after 30 minutes.';
  if (!diag.started) return 'Not recording.';
  const minutes = Math.max(1, Math.round(diag.elapsed(performance.now()) / 60_000));
  const why = diag.stopReason === 'time-limit' ? 'Stopped at the 30-minute limit' : `Stopped after ${minutes} minute${minutes === 1 ? '' : 's'}`;
  return diagSentCode ? `${why}. Sent: code ${diagSentCode}.` : `${why}. Download it or send it to the developer.`;
}

function renderDiag() {
  const now = performance.now();
  setLive($('diag-status'), diagStatusText());
  $('btn-diag-start').classList.toggle('hidden', diag.active);
  $('btn-diag-start').textContent = diag.started ? 'Start a new recording' : 'Start recording';
  $('btn-diag-stop').classList.toggle('hidden', !diag.active);
  $('btn-diag-download').disabled = !diag.started;
  $('btn-diag-send').disabled = !diag.started || diagSending;
  // Contatori che cambiano di continuo: testo normale, mai una regione live.
  const elapsed = Math.floor(diag.elapsed(now) / 1000);
  setLive($('diag-elapsed'), diag.started
    ? `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')} recorded · ${diag.landings.length} release${diag.landings.length === 1 ? '' : 's'} · ${diag.events.length} event${diag.events.length === 1 ? '' : 's'}`
    : '');
  const parts = { trace: diag.trace, landings: diag.landings, events: diag.events, durMs: diag.elapsed(now) };
  const chart = $('diag-chart');
  const width = Math.max(280, Math.round(chart.clientWidth || 640));
  chart.innerHTML = diagChartSvg(parts, { width, height: 180 });
  chart.setAttribute('aria-label', diagChartLabel(parts));
  $('diag-landings').innerHTML = landingRowsHtml(diag.landings);
  setLive($('diag-summary'), diag.landings.length ? landingSummaryText(diag.summary()) : '');
}

function openDiagPanel() {
  const panel = $('diag-panel');
  panel.classList.remove('hidden');
  $('btn-diag-open').setAttribute('aria-expanded', 'true');
  renderDiag();
  panel.scrollIntoView?.({ block: 'start', behavior: reduceMotion.matches ? 'auto' : 'smooth' });
  panel.focus({ preventScroll: true });
}

export function closeDiagPanel() {
  // Chiudere il pannello non ferma la registrazione: il link del footer lo riapre.
  $('diag-panel').classList.add('hidden');
  $('btn-diag-open').setAttribute('aria-expanded', 'false');
  $('btn-diag-open').focus();
}

export function toggleDiagPanel() {
  if ($('diag-panel').classList.contains('hidden')) openDiagPanel();
  else closeDiagPanel();
}

const diagOfferHolding = () => diagOffer?.state === 'shown';

export function autoStartDiag() {
  if (diagAutoOff || diag.active) return;
  // Una registrazione fermata a mano e non inviata, o una che la proposta
  // trattiene, non si butta.
  if (diag.started && !diagSentCode && (!diagAuto || diagOfferHolding())) return;
  startDiag({ auto: true });
}

export function startDiag({ auto = false } = {}) {
  if (diag.active) return;
  if (!auto && diag.started && !diagSentCode
    && !confirm('Start a new recording? The current one is discarded unless you downloaded it.')) return;
  diagAuto = auto;
  if (!auto) diagAutoOff = false;
  // Una registrazione nuova non è quella di cui parlava la proposta.
  if (diagOffer?.state === 'shown') hideDiagOffer('replaced');
  diag.start(performance.now());
  // Numerazione nuova: un rimando a un evento della registrazione precedente
  // non vale più.
  restartDiagSeq();
  forgetDiagRefs();
  diagSentCode = null;
  $('diag-sent').classList.add('hidden');
  // Lo stato di partenza, se un controller è già collegato.
  if (ds5 && deviceInfo) {
    diagNote('connect', { board: deviceInfo.board, fw: deviceInfo.fwversion });
    if (nvStatus) diagNote('nv', { nv: nvStatus });
    if (unsaved) diagNote('unsaved', { on: true });
    if (powerCycleApplies()) diagNote('power-cycle', { lock: 'marked' });
  }
  // Guardia per i 30 minuti senza report (controller scollegato): i report,
  // quando arrivano, fermano la registrazione da soli.
  clearTimeout(diagStopTimer);
  diagStopTimer = setTimeout(() => {
    diagStopTimer = null;
    if (diag.tick(performance.now())) diagStopped();
  }, diag.limits.maxMs + 1000);
  log(auto ? 'Diagnostic recording started automatically (it stays on this computer).' : 'Diagnostic recording started.');
  renderDiag();
}

export function stopDiag() {
  if (!diag.stop(performance.now(), 'user')) return;
  // Fermata a mano: niente più avvii automatici in questo caricamento, e
  // questa registrazione resta finché l'utente non ne avvia un'altra.
  diagAuto = false;
  diagAutoOff = true;
  clearTimeout(diagStopTimer);
  diagStopTimer = null;
  log('Diagnostic recording stopped.');
  renderDiag();
  // Il bottone premuto sparisce: il fuoco va al passo successivo.
  $('btn-diag-download').focus();
}

function diagStopped() {
  clearTimeout(diagStopTimer);
  diagStopTimer = null;
  log('Diagnostic recording stopped at the 30-minute limit.');
  renderDiag();
  // In automatico ricomincia, se c'è un controller e nessuna proposta la trattiene.
  if (diagAuto && !diagOfferHolding() && ds5) startDiag({ auto: true });
}

// Ogni esito passa di qui: una calibrazione centrata diventa la base per
// "tornato fuori centro"; un esito da capire apre la proposta d'invio.
outcomeShown.on(noteDiagOutcome);
function noteDiagOutcome(view) {
  if ((view.kind === 'quick' || view.kind === 'guided') && view.center?.committed) {
    diagCentered = view.tone === 'ok' && Number.isFinite(view.center.worst)
      ? { controller: ds5, worst: view.center.worst } : null;
  }
  const reason = diagOfferReason(view);
  if (reason) offerDiag(reason);
}

// Un test drift dopo una calibrazione centrata sullo stesso controller.
export function offerDiagIfDriftedBack({ worst, unstable }) {
  const back = driftBackReason({ centeredWorst: diagCentered?.controller === ds5 ? diagCentered.worst : NaN, driftWorst: worst, unstable });
  if (back) offerDiag(back);
}

function offerDiag(reason) {
  if (!diag.started || diagSentCode || diagOffer) return;
  diagOffer = { reason, state: 'shown' };
  const el = $('diag-offer');
  el.classList.remove('hidden');
  setLive($('diag-offer-text'), 'This page has been recording what the sticks did since you connected. It stays on this computer. Sending it lets the developer see what happened here.');
  recordEvent('diag-offer', { reason, action: 'shown' });
  log('Diagnostic recording: offered to send it.');
}

export function hideDiagOffer(action) {
  if (!diagOffer) return;
  if (diagOffer.state === 'shown') diagOffer.state = action;
  $('diag-offer').classList.add('hidden');
  recordEvent('diag-offer', { reason: diagOffer.reason, action });
}

export function downloadDiag() {
  if (!diag.started) return;
  const report = diag.report(performance.now());
  const error = validateDiagnostics(report);
  if (error) { log(`Diagnostic report not valid: ${error}.`); toast('The recording could not be exported.', 5000, { alert: true }); return; }
  try {
    const url = URL.createObjectURL(new Blob([diagnosticsJson(report)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    // Nessuna data nel nome: il file non porta orari.
    a.download = 'sense-calibrator-diagnostics.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) {
    log(`Diagnostic download failed: ${e.message || e}.`);
    toast('The download could not start in this browser.', 5000, { alert: true });
  }
}

// La conferma mostra il report che partirà, con le sue dimensioni: è quello,
// fotografato all'apertura, che "Send report" manda.
export function openDiagSend() {
  if (!diag.started || diagSending) return;
  diagSendReport = diag.report(performance.now());
  const error = validateDiagnostics(diagSendReport);
  const info = diagnosticsContents(diagSendReport);
  const tooLarge = info.bytes > diag.limits.maxBytes;
  setLive($('diag-send-what'), error ? 'This recording can’t be sent: download it instead and attach it to an issue.'
    : tooLarge ? 'This recording is too large to send: download it instead and attach it to an issue.'
      : sendSummaryText(info));
  setLive($('diag-send-msg'), '');
  $('btn-diag-send-go').disabled = !!error || tooLarge;
  $('btn-diag-send-go').textContent = 'Send report';
  if (error) log(`Diagnostic report not valid: ${error}.`);
  openModal('modal-diag-send');
}

const DIAG_SEND_ERRORS = {
  429: 'Too many reports from this connection in the last hour. Try again later, or download the file and attach it to an issue.',
  413: 'The report is too large to send. Download the file and attach it to an issue.',
  507: 'The report store is full right now. Download the file and attach it to an issue.',
};

export function cancelDiagSend() {
  if (diagSending) return;
  diagSendReport = null;
  closeModal('modal-diag-send');
}

export async function sendDiag() {
  const report = diagSendReport;
  if (!report || diagSending) return;
  diagSending = true;
  const btn = $('btn-diag-send-go');
  btn.disabled = true;
  btn.textContent = 'Sending…';
  setLive($('diag-send-msg'), 'Sending…');
  try {
    const code = await uploadDiagnostics(report, { fetchImpl: (url, init) => fetch(url, init) });
    diagSentCode = code;
    diagSendReport = null;
    closeModal('modal-diag-send');
    const sent = $('diag-sent');
    sent.innerHTML = `<p>Sent. Your report code is <code>${esc(code)}</code>. Quote it in a GitHub issue so the developer can find the report.</p>`
      + `<p><a href="${DIAG_ISSUE_URL}&amp;diagnostic-code=${encodeURIComponent(code)}" target="_blank" rel="noopener">Open an issue with this code</a></p>`;
    sent.classList.remove('hidden');
    if (diagOffer?.state === 'shown') {
      diagOffer.state = 'sent';
      recordEvent('diag-offer', { reason: diagOffer.reason, action: 'sent' });
      $('diag-offer-actions').classList.add('hidden');
      $('diag-offer-text').innerHTML = `<b>Sent, thank you.</b> Report code <code>${esc(code)}</code>. `
        + `<a href="${DIAG_ISSUE_URL}&amp;diagnostic-code=${encodeURIComponent(code)}" target="_blank" rel="noopener">Open an issue with this code</a> if you want to add details.`;
    }
    log(`Diagnostic report sent: ${code}.`);
    renderDiag();
  } catch (error) {
    const text = DIAG_SEND_ERRORS[error.status]
      ?? (error.reason === 'http' ? `The server refused the report (HTTP ${error.status}). Download the file and attach it to an issue.`
        : 'Couldn’t reach the server. Check the connection and try again, or download the file and attach it to an issue.');
    setLive($('diag-send-msg'), text);
    btn.textContent = 'Try again';
    btn.disabled = error.status === 413 || error.status === 507 || error.reason === 'invalid' || error.reason === 'too-large';
    log(`Diagnostic report not sent: ${error.message || error}.`);
  } finally {
    diagSending = false;
    $('btn-diag-send').disabled = !diag.started;
  }
}
