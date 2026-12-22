'use strict';

import { DS5, HID_FILTERS, NV_UNKNOWN_MESSAGE, POISONED_MESSAGE, isOldFirmware, parseBuildDate } from './ds5.js';
import { initGame } from './game.js';
import { initSensitivityFinder } from './sensitivity.js';
import { initPlaytest } from './playtest.js';
import { uploadCalibrationEvent } from './telemetry.js';
import {
  TELEMETRY_SCOPE, buildFlashEvent, buildGuidedEvent, buildLandingEvent, buildQuickEvent, buildRangeEvent, buildRestEvent,
  buildSaveEvent, flashResultFor, uploadEventV2, validateEventV2,
} from './telemetry-v2.js';
import { createCalTimeline } from './telemetry-timeline.js';
import { createRestNoiseCollector } from './calib/rest-noise.js';
import { createLandingDetector } from './calib/landing.js';
import { createContactFaultDetector } from './calib/contact-fault.js';
import { contactFaultView } from './ui/contact-fault-view.js';
import {
  DRIFT_MAX_RETRIES, DRIFT_MIN_STABLE, DRIFT_SETTLE_SAMPLES, DRIFT_TEST_MS, DRIFT_WINDOW,
  analyzeDrift, extractStableSamples, parseSticks, summarizeResult, verdictFor,
} from './calib/measure.js';
import { MAX_REPORT_GAP_MS, STICK_LSB, measureOffset as measureOffsetFrom, waitForStable as waitForStableFrom } from './calib/sampling.js';
import { runQuick, stablePassXY } from './calib/quick.js';
import { QUICK_CATASTROPHIC_PCT, hasLeftXSignature } from './calib/quick-policy.js';
import { createOpGate } from './calib/ops.js';
import { CENTERED_MAX, GUIDED_ONLY_MIN, LSB_PCT, WITHIN_ONE_STEP_MAX, formatOffset } from './calib/lattice.js';
import {
  driftMessage, flashSummary, guidedFarStartCopy, guidedOutcomeView, guidedQuickZoneCopy, outcomeHtml, outcomeLogLine, powerCycleReminderView, quickOutcomeView,
  driftRestedInside, quickEntryRoute, quickPreflightCheckRoute, quickPreflightRoute, rangeOutcomeView, rangeRecheckView, rangeStartFailedView,
  revertAdvice, saveCtaFor, stickTier, unsavedLostView, writeLockFor, LEFT_X_CAPPED_NOTE, LEFT_X_FOUND_NOTE,
  FIRMWARE_UPDATE_LINE, FIRMWARE_WARNING, firmwareRefusesCalibration,
} from './ui/outcome.js';
import { HANDS_OFF_LABELS, createHandsOffMeter, renderHandsOff } from './ui/hands-off.js';
import { CONNECT_CHECKLIST, connectErrorCopy } from './ui/connect-help.js';
import { rangeProgress, rangeRequirementsHtml } from './ui/range-progress.js';
import {
  WIZARD_DEFAULTS, captureRestReferenceDetailed, checkBefore, cornerProjection, createCornerTracker, farStart, gateWizardSample, restTolerance,
  wizardComparison,
} from './calib/wizard-gate.js';
import { CIRCULARITY_NORMAL, RANGE_DEFAULTS, circularityRms, createRangeTracker, rangeStatus } from './calib/range-coverage.js';
import { rangeCompletion } from './calib/range-diagnostics.js';
import {
  createDiagRecorder, diagnosticsContents, diagnosticsJson, uploadDiagnostics, validateDiagnostics,
} from './diag/recorder.js';
import {
  diagChartLabel, diagChartSvg, landingRowsHtml, landingSummaryText, sendSummaryText,
} from './diag/view.js';
import { diagOfferReason, driftBackReason } from './diag/offer.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LOCAL_PREVIEW_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const EXPERIMENTAL_PREVIEW = LOCAL_PREVIEW_HOSTS.has(location.hostname)
  && new URLSearchParams(location.search).has('preview');

// Sensitivity Finder e Gameplay Lab restano disponibili per sviluppo con
// `?preview=1`, ma non fanno parte del prodotto pubblico finché non sono pronti.
if (EXPERIMENTAL_PREVIEW) {
  for (const element of document.querySelectorAll('[data-experimental]')) {
    element.hidden = false;
  }
}

// Soglie e funzioni di misura del drift: js/calib/measure.js (pure, condivise
// con il simulatore in ops/sim e con i test).

// Calibrazione range: soglie e copertura in js/calib/range-coverage.js.
const RANGE_BINS = RANGE_DEFAULTS.bins;

let ds5 = null;
let sticks = { lx: 0, ly: 0, rx: 0, ry: 0 };
let battery = null;
let deviceInfo = null;
let unsaved = false;
// Una operazione HID alla volta (ex flag `busy`): vedi js/calib/ops.js.
const ops = createOpGate();

/* ============================== log & toast ============================== */

const logEl = $('log');
function log(msg) {
  // Locale del browser: l'interfaccia è in inglese, e 'it-IT' era un residuo.
  const ts = new Date().toLocaleTimeString(undefined, { hour12: false });
  logEl.textContent += `${ts}  ${msg}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

// `alert: true` per gli errori: il toast visibile resta nella stessa pila, ma
// il testo va anche nella regione role="alert" (#alerts), annunciata subito;
// il toast è allora aria-hidden, così lo screen reader non lo legge due volte.
function toast(msg, ms = 3200, { alert = false } = {}) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  if (alert) {
    el.setAttribute('aria-hidden', 'true');
    $('alerts').textContent = msg;
  }
  $('toasts').appendChild(el);
  setTimeout(() => {
    if (alert && $('alerts').textContent === msg) $('alerts').textContent = '';
    el.classList.add('out');
    setTimeout(() => el.remove(), 350);
  }, ms);
}

// Le regioni live (role="status") vanno riscritte solo quando il testo cambia:
// riassegnare lo stesso testo produce comunque una mutazione, e uno screen
// reader può rileggerla. Il range lo farebbe ogni 120 ms e la quick a ogni
// evento di progresso. Il confronto è con il DOM, non con una cache: se altro
// codice scrive l'elemento, il valore di riferimento resta quello vero. Per
// l'HTML si serializza il nuovo valore con lo stesso parser del browser, così
// entità e spazi non producono falsi "cambiato".
function setLive(el, value, { html = false } = {}) {
  if (!el) return;
  if (!html) {
    if (el.textContent !== value) el.textContent = value;
    return;
  }
  const probe = document.createElement('template');
  probe.innerHTML = value;
  const normalized = probe.innerHTML ?? value;
  if (el.innerHTML !== normalized) el.innerHTML = value;
}

/* ============================== dial canvas ============================== */

const INK = '#14171a';
const GRID = '#d3d7d9';
const FACE = '#ffffff';
// Inchiostro di misura (--read in style.css): solo ciò che il controller dice.
const READ = '#0046b8';
const READ_RGB = '0,70,184';
// Anello di riferimento e punti del reticolo: 4.67:1 su bianco (WCAG 1.4.11),
// lo stesso valore di --edge in style.css. Il vecchio #c9c9c5 era 1.66:1, ed è
// proprio l'anello con cui l'utente confronta il punto.
const MID = '#6f7579';
// Zoom ×10 sul centro: a scala piena 1 LSB (0.784%) è meno di un pixel, e il
// passo tra "centrato" (0.555%) e "1 passo" (1.240%) non si vede. A ×10 il
// bordo del quadrante vale il 10% e il reticolo del byte diventa visibile.
const DIAL_ZOOM = 10;
const LSB = LSB_PCT / 100; // un passo del byte, in unità normalizzate

// Faccia del quadrante: disco bianco, cerchio e croce a metà corsa, bordo a
// inchiostro e 36 tacche fuori dal bordo, una per settore del range (10°).
// Nel range il bordo resta chiaro: lì sopra si leggono i settori mancanti.
function drawFace(ctx, c, R, rim = INK) {
  ctx.fillStyle = FACE;
  ctx.beginPath(); ctx.arc(c, c, R, 0, 2 * Math.PI); ctx.fill();
  ctx.strokeStyle = GRID;
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(c, c, R / 2, 0, 2 * Math.PI); ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(c - R, c); ctx.lineTo(c + R, c);
  ctx.moveTo(c, c - R); ctx.lineTo(c, c + R);
  ctx.stroke();
  ctx.strokeStyle = MID;
  ctx.beginPath();
  for (let i = 0; i < 36; i++) {
    const a = i * Math.PI / 18, cos = Math.cos(a), sin = Math.sin(a);
    const len = i % 9 ? 5 : 9;
    ctx.moveTo(c + cos * (R + 3), c + sin * (R + 3));
    ctx.lineTo(c + cos * (R + 3 + len), c + sin * (R + 3 + len));
  }
  ctx.stroke();
  ctx.strokeStyle = rim;
  ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.arc(c, c, R, 0, 2 * Math.PI); ctx.stroke();
  ctx.lineWidth = 1;
}

class StickDial {
  constructor(canvas, { traceMode = false, dotRadius = 6 } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.traceMode = traceMode;
    this.dotRadius = dotRadius;
    this.target = null; // {x, y} normalizzato: anello bersaglio per il wizard
    this.trail = [];
    // In traceMode i massimi per settore arrivano dal tracker del range
    // (range-coverage.js), alimentato dagli input report: il quadrante li
    // disegna soltanto.
    this.bins = new Array(RANGE_BINS).fill(0);
    this.x = 0;
    this.y = 0;
    this.size = canvas.width; // dimensione logica dal markup, letta una volta sola
    this.dpr = 0;
    this.applyDpr();
  }

  // Rialloca il backing store al devicePixelRatio corrente. Va richiamata
  // quando il DPR cambia (finestra spostata su un monitor con densità diversa,
  // zoom del browser): senza, il canvas resta scalato per il vecchio DPR e i
  // quadranti restano sfocati fino a un reload.
  applyDpr() {
    const dpr = window.devicePixelRatio || 1;
    if (dpr === this.dpr) return false;
    this.dpr = dpr;
    // assegnare width/height azzera lo stato del contesto, trasformazione inclusa
    this.canvas.width = this.size * dpr;
    this.canvas.height = this.size * dpr;
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.scale(dpr, dpr);
    return true;
  }

  push(x, y) {
    this.x = x;
    this.y = y;
    if (!this.traceMode) {
      this.trail.push({ x, y });
      if (this.trail.length > 36) this.trail.shift();
    }
  }

  draw() {
    const { ctx, size } = this;
    const c = size / 2;
    const R = size / 2 - 14;
    ctx.clearRect(0, 0, size, size);
    if (this.zoom > 1) { this.drawZoomed(c, R); return; }

    drawFace(ctx, c, R, this.traceMode ? GRID : INK);

    // anello deadzone 5% di riferimento
    ctx.strokeStyle = MID;
    ctx.setLineDash([3, 4]);
    ctx.beginPath(); ctx.arc(c, c, R * 0.05 + 3, 0, 2 * Math.PI); ctx.stroke();
    ctx.setLineDash([]);

    if (this.traceMode) {
      // poligono dei massimi raggiunti
      ctx.beginPath();
      for (let i = 0; i < RANGE_BINS; i++) {
        const ang = (i + 0.5) / RANGE_BINS * 2 * Math.PI - Math.PI;
        const r = Math.min(this.bins[i], 1.05) * R;
        const px = c + Math.cos(ang) * r;
        const py = c + Math.sin(ang) * r;
        i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fillStyle = `rgba(${READ_RGB},0.1)`;
      ctx.fill();
      ctx.strokeStyle = READ;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      // I settori corti del Range restano distinguibili anche senza colore:
      // archi tratteggiati sul bordo, alla stessa soglia del tracker. Nel
      // controllo dopo rangeEnd non c'è una checklist di calibrazione.
      if (this.shortBins?.length) {
        ctx.strokeStyle = '#8a4b00';
        ctx.lineWidth = 3;
        ctx.setLineDash([3, 3]);
        for (const bin of this.shortBins) {
          const from = bin / RANGE_BINS * 2 * Math.PI - Math.PI;
          ctx.beginPath();
          ctx.arc(c, c, R, from + 0.01, from + 2 * Math.PI / RANGE_BINS - 0.01);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }
    } else {
      // scia
      for (let i = 1; i < this.trail.length; i++) {
        const a = this.trail[i - 1];
        const b = this.trail[i];
        ctx.strokeStyle = `rgba(${READ_RGB},${(i / this.trail.length) * 0.45})`;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(c + a.x * R, c + a.y * R);
        ctx.lineTo(c + b.x * R, c + b.y * R);
        ctx.stroke();
      }
    }

    // anello bersaglio (wizard)
    if (this.target) {
      ctx.strokeStyle = INK;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(c + this.target.x * R, c + this.target.y * R, this.dotRadius + 6, 0, 2 * Math.PI);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // punto corrente
    ctx.fillStyle = READ;
    ctx.beginPath();
    ctx.arc(c + this.x * R, c + this.y * R, this.dotRadius, 0, 2 * Math.PI);
    ctx.fill();
  }

  // Vista ×10 (solo quadranti principali): bordo = 10% di offset, anello
  // tratteggiato = CENTERED_MAX (il confine del verdetto "Centered"), punti =
  // i valori che il byte può davvero assumere vicino al centro. Il punto a
  // riposo cade su uno dei quattro punti interni (0.555%) o su un gradino
  // fuori dall'anello (1.240%): è la quantizzazione che il numero nasconde.
  drawZoomed(c, R) {
    const { ctx } = this;
    const k = DIAL_ZOOM * R; // px per unità normalizzata
    drawFace(ctx, c, R);

    ctx.fillStyle = MID;
    for (let i = -4; i < 4; i++) {
      for (let j = -4; j < 4; j++) {
        ctx.beginPath();
        ctx.arc(c + (i + 0.5) * LSB * k, c + (j + 0.5) * LSB * k, 1.3, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
    ctx.strokeStyle = MID;
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.arc(c, c, (CENTERED_MAX / 100) * k, 0, 2 * Math.PI); ctx.stroke();
    ctx.setLineDash([]);

    // Fuori scala il punto resta sul bordo, nella sua direzione: si vede da
    // che parte è, non dove. La scia è ritagliata al cerchio.
    const clampToRim = (x, y) => {
      const r = Math.hypot(x, y) * DIAL_ZOOM;
      const f = r > 1 ? 1 / r : 1;
      return [c + x * k * f, c + y * k * f];
    };
    ctx.save();
    ctx.beginPath(); ctx.arc(c, c, R, 0, 2 * Math.PI); ctx.clip();
    for (let i = 1; i < this.trail.length; i++) {
      const a = this.trail[i - 1];
      const b = this.trail[i];
      ctx.strokeStyle = `rgba(${READ_RGB},${(i / this.trail.length) * 0.45})`;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(c + a.x * k, c + a.y * k);
      ctx.lineTo(c + b.x * k, c + b.y * k);
      ctx.stroke();
    }
    ctx.restore();

    const [px, py] = clampToRim(this.x, this.y);
    ctx.fillStyle = READ;
    ctx.beginPath();
    ctx.arc(px, py, this.dotRadius, 0, 2 * Math.PI);
    ctx.fill();

    ctx.fillStyle = INK;
    ctx.font = '500 13px Archivo, Arial, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText('×10 · edge 10%', c + R + 14, 11);
    ctx.textAlign = 'start';
  }
}

const dialL = new StickDial($('dial-l'));
const dialR = new StickDial($('dial-r'));
const dialRangeL = new StickDial($('dial-range-l'), { traceMode: true });
const dialRangeR = new StickDial($('dial-range-r'), { traceMode: true });
const dialWizL = new StickDial($('dial-wiz-l'), { dotRadius: 4 });
const dialWizR = new StickDial($('dial-wiz-r'), { dotRadius: 4 });
const allDials = [dialL, dialR, dialRangeL, dialRangeR, dialWizL, dialWizR];

// Zoom ×10, per quadrante: è solo disegno, non tocca misure né verdetti.
for (const [side, dial, name] of [['l', dialL, 'Left'], ['r', dialR, 'Right']]) {
  const btn = $(`btn-zoom-${side}`);
  const canvas = $(`dial-${side}`);
  btn.addEventListener('click', () => {
    const on = btn.getAttribute('aria-pressed') !== 'true';
    dial.zoom = on ? DIAL_ZOOM : 1;
    btn.setAttribute('aria-pressed', String(on));
    canvas.setAttribute('aria-label', on
      ? `${name} stick position, center zoomed ×10: edge 10%, dashed ring ${CENTERED_MAX}%`
      : `${name} stick position`);
  });
}

// Il DPR non ha un evento dedicato: si osserva con una media query costruita
// sul valore corrente, che scatta appena quel valore smette di essere vero.
// Va riarmata a ogni cambio, perché la query è legata al DPR di allora.
let dprQuery = null;
function watchDpr() {
  dprQuery?.removeEventListener('change', onDprChange);
  dprQuery = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  dprQuery.addEventListener('change', onDprChange);
}
function onDprChange() {
  // applyDpr azzera il canvas: i quadranti attivi si ridisegnano al frame
  // successivo, gli altri quando il loro modale torna visibile.
  for (const d of allDials) d.applyDpr();
  watchDpr();
}
watchDpr();

/* ============================== render loop ============================== */

let lastReadout = 0;
function frame(ts) {
  dialL.push(sticks.lx, sticks.ly);
  dialR.push(sticks.rx, sticks.ry);
  dialL.draw();
  dialR.draw();

  if (!$('wizard-live').classList.contains('hidden')
      && !$('modal-wizard').classList.contains('hidden')) {
    dialWizL.push(sticks.lx, sticks.ly);
    dialWizR.push(sticks.rx, sticks.ry);
    dialWizL.draw();
    dialWizR.draw();
  }

  if (ds5) {
    // Solo disegno: i settori del range sono alimentati da onInputReport.
    if (rangeSession || rangeCheck) {
      dialRangeL.push(sticks.lx, sticks.ly);
      dialRangeR.push(sticks.rx, sticks.ry);
      dialRangeL.draw();
      dialRangeR.draw();
      updateRangeUI(ts);
    }

    if (ts - lastReadout > 100) {
      lastReadout = ts;
      const f = v => (v >= 0 ? '+' : '') + v.toFixed(3);
      $('ro-lx').textContent = f(sticks.lx);
      $('ro-ly').textContent = f(sticks.ly);
      $('ro-rx').textContent = f(sticks.rx);
      $('ro-ry').textContent = f(sticks.ry);
      $('ro-lo').textContent = (Math.hypot(sticks.lx, sticks.ly) * 100).toFixed(1) + '%';
      $('ro-ro').textContent = (Math.hypot(sticks.rx, sticks.ry) * 100).toFixed(1) + '%';
    }
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

/* ============================== connessione ============================== */

function setConnChip(connected) {
  $('conn-dot').classList.toggle('on', connected);
  $('chip-conn').classList.toggle('chip-on', connected);
  $('chip-conn-text').textContent = connected ? 'Connected · USB' : 'Not connected';
}

function showHeroError(html) {
  const el = $('hero-error');
  el.innerHTML = html;
  el.classList.remove('hidden');
}

// Selettore vuoto o apertura fallita: la lista di controlli al posto del
// silenzio (prima `devices.length === 0` usciva senza dire nulla).
function showConnectHelp(status = '') {
  $('connect-help-list').innerHTML = CONNECT_CHECKLIST.map(item => `<li>${esc(item)}</li>`).join('');
  $('connect-help').classList.remove('hidden');
  setLive($('connect-help-status'), status);
}

function showConnectError(error) {
  const copy = connectErrorCopy(error);
  showHeroError(`<b>${esc(copy.title)}</b> ${esc(copy.detail)}`);
  showConnectHelp();
}

/* Browser senza WebHID (mobile e tablet in generale, Safari, Firefox).
   Solo presentazione: sostituisce la CTA con un'istruzione chiara e lascia
   leggibili hero, steps e FAQ. Nessun impatto sulla calibrazione. */
function showUnsupported() {
  const touchOnly = window.matchMedia('(pointer: coarse)').matches;
  if (!touchOnly) {
    $('unsupported-title').textContent = 'Open this page in Chrome or Edge';
    $('unsupported-msg').innerHTML = 'This tool needs WebHID on a computer. Open this page in '
      + '<b>desktop Chrome or Edge</b> and connect a standard DualSense with a USB data cable. '
      + 'Safari and Firefox don’t support WebHID.';
  }
  // Sul telefono il foglio di condivisione nativo (mail, messaggi, AirDrop) è
  // il modo più rapido per ritrovare il link sul computer. Solo se esiste.
  if (touchOnly && typeof navigator.share === 'function') $('btn-share-link').hidden = false;
  $('btn-connect').disabled = true;
  document.querySelector('.hero-cta').classList.add('hidden');
  // "NOT CONNECTED" qui è rumore: non si potrà mai connettere nulla.
  // Liberato lo spazio, la topbar può tenere l'etichetta "GitHub" (vedi CSS).
  $('chip-conn').classList.add('hidden');
  document.body.classList.add('no-hid');
  $('unsupported').classList.remove('hidden');
}

// "Invia al computer": condivisione nativa. Annullare il foglio non è un errore;
// se la condivisione fallisce resta "Copia link" accanto.
const btnShareLink = $('btn-share-link');
if (btnShareLink) {
  btnShareLink.addEventListener('click', async () => {
    try {
      await navigator.share({
        title: 'Sense Calibrator',
        text: 'Open on a computer in Chrome or Edge, with the DualSense plugged in by USB.',
        url: location.href,
      });
    } catch (error) {
      if (error?.name !== 'AbortError') toast('Sharing didn’t work here. Use Copy link instead.');
    }
  });
}

// "Copia link": su mobile l'azione utile è mandarsi la pagina sul desktop.
const btnCopyLink = $('btn-copy-link');
if (btnCopyLink) {
  btnCopyLink.addEventListener('click', async () => {
    const url = location.href;
    let ok = false;
    try {
      await navigator.clipboard.writeText(url);
      ok = true;
    } catch {
      // contesti non sicuri / permessi negati
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      ta.remove();
    }
    const fallback = $('copy-link-url');
    if (ok) {
      const hadFallbackFocus = document.activeElement === fallback;
      fallback.hidden = true;
      if (hadFallbackFocus) btnCopyLink.focus();
    } else {
      fallback.value = url;
      fallback.hidden = false;
      fallback.focus();
      fallback.select();
    }
    btnCopyLink.textContent = ok ? 'Link copied' : 'Select and copy the link below';
    toast(ok ? 'Link copied — open it on a desktop with Chrome or Edge.' : 'Select and copy the link below');
    setTimeout(() => { btnCopyLink.textContent = 'Copy link'; }, 2400);
  });
}

const NV_CHIP_TITLE = 'State of the controller\'s non-volatile memory';
const NV_LOCKED_MESSAGE = 'The controller’s memory is locked, as it normally is: calibrations stay temporary until you write them to memory.';
const NV_UNLOCKED_MESSAGE = 'Memory unlocked: changes may be permanent. Restart the controller.';
const NV_UNKNOWN_STATE_MESSAGE = 'The controller did not report its memory state. Calibration is allowed, but changes may not be temporary.';
const NV_PENDING_MESSAGE = 'The controller has a save pending: restart it (Restart button) before calibrating.';

// Stato della memoria letto alla connessione (e dopo ogni flash). Solo lettura:
// alla connessione non si scrive nulla, nemmeno il lock automatico di upstream
// (rimandato finché la verifica hardware H3 non lo giustifica).
let nvStatus = null;
// Ultimo stato mostrato nel chip (incluso 'poisoned'): lo usa il testo dell'esito
// rapido, che consiglia lo spegnimento solo se è 'locked'.
let lastNvStatus = null;

function setNvChip(nv) {
  lastNvStatus = nv?.status ?? null;
  const el = $('chip-nvs');
  el.classList.remove('hidden', 'chip-warn', 'chip-on');
  el.title = NV_CHIP_TITLE;
  if (!nv) { el.classList.add('hidden'); return; }
  if (nv.status === 'locked') {
    // "Locked" è lo stato normale: il nome vecchio ("NVS protected") non diceva
    // a chi gioca se fosse un bene o un problema.
    el.textContent = 'Memory locked (normal)';
    el.title = NV_LOCKED_MESSAGE;
    el.classList.add('chip-on');
  }
  else if (nv.status === 'unlocked') {
    el.textContent = 'Memory unlocked';
    el.title = NV_UNLOCKED_MESSAGE;
    el.classList.add('chip-warn');
  } else if (nv.status === 'pending_reboot') {
    el.textContent = 'Restart required';
    el.title = NV_PENDING_MESSAGE;
    el.classList.add('chip-warn');
  } else if (nv.status === 'poisoned') {
    el.textContent = 'Not responding';
    el.title = POISONED_MESSAGE;
    el.classList.add('chip-warn');
  } else {
    el.textContent = 'Memory state unknown';
    el.title = NV_UNKNOWN_STATE_MESSAGE;
    el.classList.add('chip-warn');
  }
}

// Firmware 2020–2021: avviso con conferma, una volta per connessione. Upstream
// li blocca; i nostri dati non mostrano fallimenti, quindi non si blocca (C2-10).
let oldFirmwareAck = false;

// Gate comune prima di aprire Quick, Guided o Range. Blocca SOLO su stati
// confermati: memoria sbloccata (ogni calibrazione "temporanea" potrebbe finire
// dritta in NVS) o controller avvelenato da un timeout. `unknown`/`error`
// mostrano l'avviso nel chip ma lasciano calibrare (C2-19).
function calibrationAllowed() {
  if (!ds5 || ops.busy) return false;
  if (ds5.poisoned) { toast(POISONED_MESSAGE, 7000); return false; }
  if (nvStatus === 'unlocked') { toast(NV_UNLOCKED_MESSAGE, 7000); return false; }
  if (!oldFirmwareAck && isOldFirmware(deviceInfo?.buildDate)) {
    const year = parseBuildDate(deviceInfo.buildDate).year;
    const go = confirm(`This controller runs firmware built in ${year}. Calibration has not been verified on firmware this old; `
      + 'updating it from a PS5 first is safer. Continue anyway?');
    if (!go) return false;
    oldFirmwareAck = true;
  }
  return true;
}

function setBatteryChip() {
  const el = $('chip-battery');
  if (!battery) { el.classList.add('hidden'); updateBatteryHints(); return; }
  el.classList.remove('hidden');
  el.textContent = battery.charging ? `Charging · ${battery.level}%` : `Battery ${battery.level}%`;
  updateBatteryHints();
}

// Batteria bassa e non in carica: un controller che si spegne a metà
// calibrazione la interrompe. Solo un avviso: non blocca nulla.
const LOW_BATTERY_PCT = 20;
function updateBatteryHints() {
  const low = !!battery && !battery.charging && battery.level <= LOW_BATTERY_PCT;
  const text = low
    ? `Battery at ${battery.level}% and not charging. If the controller shuts down mid-calibration, the calibration is interrupted: charge it first, or use a USB port that charges it.`
    : '';
  for (const id of ['quick-battery', 'wizard-battery']) {
    const el = $(id);
    el.textContent = text;
    el.classList.toggle('hidden', !low);
  }
}

async function refreshNv(controller = ds5) {
  if (!controller) return;
  const nv = await controller.queryNvStatus();
  // Il controller può essere cambiato durante l'attesa: il chip è del nuovo.
  if (ds5 !== controller) return nv;
  nvStatus = nv.status;
  setNvChip(controller.poisoned ? { status: 'poisoned' } : nv);
  diagNote('nv', { nv: nv.status });
  return nv;
}

// Il DS5 ha smesso di rispondere (timeout): nessun altro comando su questa
// connessione. Se il comando appeso era un commit la RAM (o la NVS) può essere
// cambiata, quindi lo stato "non salvato" si alza per prudenza.
let flashing = false;
function onControllerPoisoned(controller, error) {
  if (ds5 !== controller) return;
  if (error.committed) setUnsaved(true);
  setNvChip({ status: 'poisoned' });
  updateWriteLock();
  log(`Controller not responding: ${error.message}.`);
  // Durante il flash il messaggio giusto è quello sullo stato della memoria,
  // mostrato da doFlash.
  if (!flashing) toast(POISONED_MESSAGE, 8000, { alert: true });
}

const CONNECT_LABEL = 'Connect DualSense';
function setConnecting(on) {
  const btn = $('btn-connect');
  if (!btn || !navigator.hid) return;
  btn.disabled = on;
  btn.textContent = on ? 'Connecting…' : CONNECT_LABEL;
}

const isDualSense = device => device?.vendorId === 0x054c && device?.productId === 0x0ce6;
const isUsbDevice = device => !new DS5(device).isBluetooth();

async function connect() {
  if (!navigator.hid) {
    showHeroError('<b>WebHID not available.</b> Use Chrome or Edge: Safari and Firefox don’t support access to HID devices.');
    return;
  }
  if (adopting) return;
  const previousFocus = document.activeElement;
  $('hero-error').classList.add('hidden');
  setLive($('hero-error'), '', { html: true });
  setLive($('connect-help-status'), '');
  $('connect-help').classList.add('hidden');
  try {
    const devices = await navigator.hid.requestDevice({ filters: HID_FILTERS });
    // Selettore vuoto o chiuso senza scegliere: il browser non dice quale dei
    // due, quindi la lista vale per entrambi.
    if (devices.length === 0) {
      showConnectHelp('No controller was selected. If yours was missing, try the checks below.');
      return;
    }
    await adopt(devices.find(isUsbDevice) ?? devices[0], { explicit: true, previousFocus });
  } catch (error) {
    showConnectError(error);
    log(`Connection error: ${error.name ? `${error.name}: ` : ''}${error.message || error}`);
  }
}

// Un solo adopt alla volta: auto-connessione al boot, evento `connect` e click
// su Connect arrivavano tutti qui, e due adopt paralleli producevano due eventi
// connect e due catene di test drift. `aborted` lo alza la disconnessione del
// dispositivo in corso di adozione, anche prima che diventi `ds5`.
let adopting = null; // { device, aborted }
let autoDriftTimer = null;

async function adopt(device, { explicit = false, previousFocus = document.activeElement } = {}) {
  if (adopting || (ds5 && ds5.device === device)) return;
  const attempt = { device, aborted: false };
  adopting = attempt;
  setConnecting(true);
  try {
    if (!device.opened) await device.open();
    if (attempt.aborted) return;
    const candidate = new DS5(device, log, {
      timers: pageClock,
      onPoison: error => onControllerPoisoned(candidate, error),
    });

    if (candidate.isBluetooth()) {
      await candidate.close();
      showHeroError('<b>Controller on Bluetooth.</b> Calibration requires a <b>USB cable</b> connection: plug it in and try again.');
      return;
    }

    ds5 = candidate;
    oldFirmwareAck = false;
    log(`Connected: ${device.productName}`);
    setConnChip(true);

    device.oninputreport = onInputReport;

    // Info dispositivo e stato NVS: solo letture. Dopo ogni await il
    // controller può essere stato scollegato (teardown ha già mostrato la
    // hero): allora questo adopt non tocca più nulla.
    const info = await candidate.getInfo();
    if (ds5 !== candidate) return;
    deviceInfo = info;
    renderDeviceInfo(info);
    diagNote('connect', { board: info.board, fw: info.fwversion });
    autoStartDiag();
    const key = await localDeviceKey(info.serial);
    if (ds5 !== candidate) return;
    deviceKey = key;
    calTimeline.connected(key);
    const nv = await refreshNv();
    if (ds5 !== candidate) return;
    reapplyCenterWriteLock();
    reapplyRangeWriteLock(key);
    reapplyPowerCycle();
    reapplyLostSave(key);

    // La connessione esplicita porta al test, salvo una nuova scelta di link
    // durante l'I/O. Quella automatica sposta solo il fuoco rimasto nella
    // vista che stiamo nascondendo: BODY e le altre parti della pagina restano.
    const active = document.activeElement;
    const inHero = $('view-hero').contains?.(active) === true;
    const choseAnotherLink = active?.tagName === 'A' && active !== previousFocus;
    const handoffFocus = explicit
      ? !choseAnotherLink && (inHero || active === document.body || active === $('btn-connect'))
      : inHero;
    $('view-hero').classList.add('hidden');
    $('view-device').classList.remove('hidden');
    $('hero-error').classList.add('hidden');
    $('connect-help').classList.add('hidden');
    if (handoffFocus && !activeModalEl()) $('drift-card').focus();

    recordEvent('connect', {
      color: info.color ?? null,
      build: info.buildDate ?? null,
    });

    if (nv?.status === 'unlocked') {
      log(NV_UNLOCKED_MESSAGE);
      toast(NV_UNLOCKED_MESSAGE, 8000);
    } else if (nv?.status === 'pending_reboot') {
      toast(NV_PENDING_MESSAGE, 6000);
    } else if (nv?.status !== 'locked') {
      log(`NVS status: ${nv?.status ?? 'n/a'}. ${NV_UNKNOWN_STATE_MESSAGE}`);
    }
    if (isOldFirmware(info.buildDate)) log(`Old firmware (${info.buildDate}): calibration will ask for confirmation.`);

    // test drift automatico dopo un breve assestamento; il timer è di questa
    // connessione e teardown lo cancella.
    autoDriftTimer = setTimeout(() => {
      autoDriftTimer = null;
      if (ds5 === candidate) startDriftTest(true);
    }, 900);
  } finally {
    if (adopting === attempt) adopting = null;
    setConnecting(false);
  }
}

// Il seriale identifica il controller: nascosto di default, perché chi
// condivide uno screenshot del risultato non lo pubblichi senza volerlo.
let serialShown = false;
const maskSerial = serial => (serial.length > 4 ? `Serial •••• ${serial.slice(-4)}` : 'Serial ••••');
function renderSerial() {
  const serial = deviceInfo?.serial;
  $('device-sub').textContent = serial ? (serialShown ? serial : maskSerial(serial)) : 'serial number not available';
  const btn = $('btn-serial');
  btn.classList.toggle('hidden', !serial);
  btn.textContent = serialShown ? 'Hide serial' : 'Show serial';
  btn.setAttribute('aria-pressed', String(serialShown));
}

function renderDeviceInfo(info) {
  serialShown = false;
  renderSerial();
  const rows = [];
  if (info.color) rows.push(['Color', info.color]);
  if (info.board) rows.push(['Board', info.board]);
  if (info.buildDate) rows.push(['Firmware', info.buildDate]);
  if (info.fwversion) rows.push(['Version', '0x' + info.fwversion.toString(16)]);
  $('device-info').innerHTML = rows
    .map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`)
    .join('');
  renderFirmwareWarning(info);
}

// Scheda + firmware su cui la calibrazione non è mai partita nei dati
// (firmwareRefusesCalibration): avviso nella scheda del controller, nessun
// blocco. Regione live: il testo si scrive solo quando cambia, e teardown lo
// svuota, così una nuova connessione lo annuncia di nuovo.
function renderFirmwareWarning(info) {
  const device = { board: info?.board ?? null, fw: info?.fwversion ?? null };
  const on = firmwareRefusesCalibration(device);
  setLive($('fw-warning'), on ? FIRMWARE_WARNING : '');
  $('fw-warning').classList.toggle('hidden', !on);
  if (on) recordEvent('firmware-warning', device);
}
// La riga sull'aggiornamento in coda a un pannello di avvio fallito.
const withFirmwareLine = (view, device, failedStart) => (failedStart && firmwareRefusesCalibration(device ?? {})
  ? { ...view, lines: [...view.lines, FIRMWARE_UPDATE_LINE] } : view);

function finalizeInterruptedWizard(w, { now = false } = {}) {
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
      centerState = view.center;
      lastCenterView = view;
      updateWriteLock();
    }
  }
  emitCalibV2(ctx => buildGuidedEvent(ctx, {
    outcome: 'disconnected', committed: !!w.committed, needsPowerCycle: leftOpen,
    step: w.step ?? 0, before: w.before, after: null,
    timeouts: w.timeouts, escaped: w.escaped, durMs: performance.now() - (w.startedAt ?? performance.now()),
  }), { device: w.device ?? null, controller: w.controller, epoch: w.op?.epoch, now });
  recordEvent('wizard', { done: false, step: w.step ?? null, before: w.before ?? null,
    samples: w.samples, timeouts: w.timeouts, escaped: w.escaped, aborted: 'disconnected' });
  noteWizardFarFailure(w);
}

function teardown(message = null) {
  // Prima di chiudere i modali e togliere la vista del controller: il loro
  // owner gestisce la chiusura, poi riprendiamo solo il fuoco che scompariva.
  const active = document.activeElement;
  const restoreConnectFocus = $('view-device').contains?.(active) === true
    || [...document.querySelectorAll('.modal')].some(modal => modal.contains?.(active));
  // Prima di azzerare lo stato: il blocco di Write letto qui è ancora quello
  // del controller che se ne va.
  // Fra due click non c'è una promise in attesa: il catch non vedrà lo stacco.
  finalizeInterruptedWizard(wizard);
  if (rangeOpening) reportAbandonedRange(rangeOpening);
  if (rangeSession) reportAbandonedRange(rangeSession);
  if (rangeClosing) reportAbandonedRange(rangeClosing);
  // Una calibrazione salvabile mai scritta: al ricollegamento dello stesso
  // controller il pannello lo dice (unsavedLostView). Letto prima di azzerare.
  if (unsaved && currentWriteLock().mode === 'allowed') lostSave = { key: deviceKey };
  closeSaveChapter('disconnected');
  restNoise.reset();
  landingDetector.reset();
  clearContactFault();
  calTimeline.disconnected();
  if (diag.active) {
    diagNote('disconnect');
    diag.gap();
  }
  const hadUnsaved = unsaved;
  const nvAtExit = lastNvStatus;
  ds5 = null;
  flashing = false;
  battery = null;
  deviceInfo = null;
  renderFirmwareWarning(null);
  nvStatus = null;
  oldFirmwareAck = false;
  rangeSession = null;
  rangeOpening = null;
  rangeCheck = null;
  rangeIntro = null;
  // Il blocco della scrittura NON decade allo scollegamento: vedi
  // rangeWriteLocks. Resta la chiave del controller che l'ha prodotto.
  deviceKey = null;
  if (adopting) adopting.aborted = true;
  clearTimeout(autoDriftTimer);
  autoDriftTimer = null;
  stopDriftLoop();
  driftTest = null;
  // Stato per dispositivo: niente deve sopravvivere al controller che l'ha
  // prodotto (i quadranti disegnavano l'ultima posizione, il verdetto drift
  // del vecchio controller veniva confrontato col nuovo).
  sticks = { lx: 0, ly: 0, rx: 0, ry: 0 };
  wizard = null;
  quickPreflightBlocked = false;
  lastDriftResult = null;
  rangeRecheck = null;
  lastBattery = 0;
  modalReturnFocus.clear();
  ops.reset();
  // L'esito e il blocco di Write sono del controller che se ne va.
  centerState = null;
  rangeState = null;
  lastCenterView = null;
  clearOutcome();
  setConnChip(false);
  setNvChip(null);
  setBatteryChip();
  setUnsaved(false);
  closeAllModals();
  $('view-device').classList.add('hidden');
  $('view-hero').classList.remove('hidden');
  if (restoreConnectFocus && !activeModalEl()) $('btn-connect').focus();
  if (message) toast(message);
  // La calibrazione in RAM non è stata scritta. Cosa faccia lo scollegamento
  // (H11) non è verificato: il testo non promette né che sia persa né che resti.
  if (hadUnsaved) toast(unsavedOnExitMessage(nvAtExit), 10000);
  syncBusyTitle();
}

function unsavedOnExitMessage(nv) {
  const off = revertAdvice(nv);
  return 'The calibration was never written to memory. '
    + (off ?? 'We haven’t confirmed whether disconnecting discards it: run the drift test when you reconnect.');
}

async function disconnect() {
  if (ds5) {
    const d = ds5;
    ds5 = null;
    await d.close().catch(() => {});
  }
  teardown();
  log('Disconnected.');
}

/* ============================== input report ============================== */

let lastBattery = 0;

// Chi attende campioni stick (waitForStable) viene notificato dagli input
// report HID: continuano ad arrivare anche quando i timer della pagina sono
// throttlati (finestra in background durante la calibrazione).
const stickListeners = new Set();
let lastStickReportAt = null;
function notifyStickSample() {
  for (const fn of stickListeners) fn();
}

// Sorgente e orologio per js/calib: gli stessi input report e timer di sempre,
// passati come dipendenze così che il simulatore possa sostituirli.
const stickSource = {
  subscribe(fn) {
    stickListeners.add(fn);
    return () => { stickListeners.delete(fn); };
  },
  get sticks() { return sticks; },
  get reportTime() { return lastStickReportAt; },
  now: () => performance.now(),
};
// Arrow function, non i riferimenti nudi: `window.setTimeout` chiamato come
// metodo di un altro oggetto lancia "Illegal invocation".
const pageClock = {
  sleep,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: id => clearTimeout(id),
};
const waitForStable = options => waitForStableFrom(stickSource, pageClock, options);
const measureOffset = (ms, options) => measureOffsetFrom(stickSource, pageClock, ms, options);

function onInputReport(event) {
  const parsed = parseSticks(event.reportId, event.data);
  if (!parsed) return;
  const d = event.data;
  const handledAt = performance.now();
  // Il timestamp dell'evento risale al report, non al momento in cui il main
  // thread riesce a gestirlo. Rifiutiamo formati epoch o valori impossibili.
  const eventAt = event.timeStamp;
  lastStickReportAt = Number.isFinite(eventAt) && eventAt > 0
    && eventAt <= handledAt + 50 && eventAt >= handledAt - 60_000 ? eventAt : handledAt;
  sticks = parsed;
  notifyStickSample();
  if (diag.active) feedDiag();
  playtest?.feedSample(sticks, performance.now());

  if (driftTest) driftSample();

  // Copertura del range e verifica dagli input report (~250 Hz), mai da rAF:
  // a 60 Hz una rotazione veloce saltava metà dei settori, e in una tab in
  // background rAF si ferma del tutto.
  if (rangeSession) rangeSession.tracker.push(sticks);
  if (rangeCheck) rangeCheck.tracker.push(sticks);
  // Raggiungimento dell'angolo del wizard, anch'esso dagli input report.
  if (wizard?.tracker) wizard.tracker.push(sticks);

  const now = performance.now();
  feedHandsOff(now);
  feedRestNoise(now);
  feedLandings(now);
  feedContactFault(now);
  if (now - lastBattery > 2000 && ds5) {
    lastBattery = now;
    battery = ds5.parseBattery(d);
    setBatteryChip();
  }
}

/* ============================== mani lontane ============================== */

// Misuratore nei modali Quick e Guided (js/ui/hands-off.js), alimentato dagli
// input report come ogni altra misura: niente timer, niente rAF.
// Il misuratore vede solo il movimento: un pollice fermo è "Not moving". Quando
// la pagina SA già di una tenuta il livello diventa `held` ("Stick held: let
// go"), così il misuratore non contraddice il messaggio del modale.
const handsOff = createHandsOffMeter();
// Rapida: vero dalle fasi held/stalled/unstable (e dal preflight fallito) fino
// al prossimo segno che gli stick sono stati lasciati (pass, resumed, verify,
// next, un campione preso).
let quickHoldKnown = false;
function handsOffTarget() {
  if (!$('modal-quick').classList.contains('hidden')) return ['quick-handsoff', HANDS_OFF_LABELS.quick, () => quickHoldKnown];
  if (!$('modal-wizard').classList.contains('hidden')) return ['wizard-handsoff', HANDS_OFF_LABELS.guided, () => wizardHoldKnown(wizard)];
  return null;
}
// Wizard: (1) nella fase degli angoli uno stick è ancora sull'angolo (stessa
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
function feedHandsOff(now) {
  const target = handsOffTarget();
  if (!target) return;
  const level = handsOff.push(sticks, now);
  renderHandsOff($(target[0]), target[2]() ? 'held' : level, target[1]);
}
function resetHandsOff() {
  quickHoldKnown = false;
  handsOff.reset();
  renderHandsOff($('quick-handsoff'), 'unknown', HANDS_OFF_LABELS.quick);
  renderHandsOff($('wizard-handsoff'), 'unknown', HANDS_OFF_LABELS.guided);
  updateBatteryHints();
}

/* ============================== test drift ============================== */

let driftTest = null;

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

function cancelDriftTest() {
  if (!driftTest) return;
  stopDriftLoop();
  driftTest = null;
  $('drift-card').dataset.state = 'idle';
  $('drift-progress').classList.add('hidden');
  $('drift-status').textContent = 'Waiting…';
}

function startDriftTest(auto = false) {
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
  const card = $('drift-card');
  card.dataset.state = 'testing';
  $('drift-status').textContent = 'Test running: don’t touch the sticks…';
  $('drift-progress').classList.remove('hidden');
  $('verdict-l').classList.add('hidden');
  $('verdict-r').classList.add('hidden');
  driftRaf = requestAnimationFrame(driftTick);
}

function driftSample() {
  const test = driftTest;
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

let lastDriftResult = null;
// Numero del commit (setUnsaved(true)) dopo cui è stato misurato
// lastDriftResult: il "prima" del ricontrollo post-range vale solo se nessuna
// calibrazione è arrivata dopo il test.
let lastDriftCommit = -1;
let commitSeq = 0;
// Controller su cui è stato misurato lastDriftResult (teardown lo azzera già;
// qui lo si dice esplicitamente per freshDriftResult).
let lastDriftController = null;
// Il test drift vale per Quick (raggio, rotta) solo se misurato DOPO l'ultimo
// commit e sullo stesso controller: dopo una calibrazione il centro è cambiato
// e un "fermo dentro il raggio" di prima non dice più nulla.
function freshDriftResult(controller = ds5) {
  return lastDriftResult && lastDriftCommit === commitSeq && lastDriftController === controller && controller
    ? lastDriftResult : null;
}

// Ricontrollo del centro dopo un range completo (H12, non verificato su
// hardware; telemetria v2: centro fuori 12 volte su 13 dopo un range
// completo). Lo risolve il primo test drift stabile sullo stesso controller
// senza commit in mezzo; nessun comando HID, solo la misura che il test fa già.
// Un risultato instabile o mancante lo lascia in attesa (Write resta guarded).
let rangeRecheck = null;

function resolveRangeRecheck(result) {
  const pending = rangeRecheck;
  rangeRecheck = null;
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
  const back = driftBackReason({ centeredWorst: diagCentered?.controller === ds5 ? diagCentered.worst : NaN, driftWorst: worst, unstable: result.unstable === true });
  if (back) offerDiag(back);
  // Testo e instradamento dal livello peggiore (js/ui/outcome.js): ≥15% →
  // Guided, Pinned → Range e ricontrollo del centro, rumore → "il rumore resta".
  $('drift-status').textContent = driftMessage(result, { previous: prev, unsaved, writeLock: currentWriteLock().mode }).text;
}

/* ============================== unsaved / flash ============================== */

function setUnsaved(v) {
  if (v) commitSeq += 1;
  // Con il controller ancora collegato: allo scollegamento la pagina dimentica
  // lo stato, ma il controller non ha salvato nulla.
  if (v !== unsaved && ds5) diagNote('unsaved', { on: v });
  if (v && !unsaved) openSaveChapter();
  unsaved = v;
  $('banner-unsaved').classList.toggle('hidden', !v);
  // Il segno per la scheda si alza con la RAM cambiata e si abbassa solo con
  // un salvataggio riuscito: uno scollegamento non prova che sia stata persa.
  if (v) markTabUnsaved(true);
  updateWriteLock();
  if (v) {
    // Ogni nuovo commit riporta l'attenzione sul passo di salvataggio, ma al
    // frame dopo: showOutcome, chiamato subito dopo, deve aver già scritto
    // l'esito sopra, e con un modale aperto si aspetta la sua chiusura.
    saveRevealPending = true;
    requestAnimationFrame(revealSaveStep);
  } else {
    saveRevealPending = false;
    saveAnnounced = false;
    setLive($('save-step-live'), '');
  }
  syncSaveReminder();
}

/* --------- ultimo passo: Write, dove l'utente sta guardando --------- */

// Dal test con un DualSense vero: dopo la rapida l'unico invito a salvare era
// un banner in fondo alla pagina, sotto tutte le azioni, e veniva mancato. Ora
// il blocco sta subito sotto l'esito e, quando compare, scorre in vista, fa un
// solo impulso e si annuncia una volta; un promemoria fisso resta finché non
// si salva. Nessuna di queste cose apre il modale di Write da sola.
let saveRevealPending = false;
let saveAnnounced = false;
let saveStepInView = false;

function revealSaveStep() {
  // Con un modale aperto (wizard su "Done", passo di verifica del range) il
  // blocco è dietro il backdrop: ci pensa closeModal alla chiusura.
  if (!saveRevealPending || !unsaved || activeModalEl()) return;
  saveRevealPending = false;
  const el = $('banner-unsaved');
  const lock = currentWriteLock();
  // Con Write spento non si scorre né si richiama l'occhio: il pannello
  // dell'esito spiega cosa fare (e le sue uscite, Guided e recovery, restano
  // in vista), e il blocco sotto dice perché non si può salvare.
  if (lock.mode !== 'disabled') {
    // Esito e passo insieme, se ci stanno: il passo da solo in cima nasconde
    // sotto la topbar il risultato che dà senso al salvataggio.
    const behavior = reduceMotion.matches ? 'auto' : 'smooth';
    const outcome = $('calib-outcome');
    const both = !outcome.classList.contains('hidden') && el.getBoundingClientRect && typeof getComputedStyle === 'function'
      ? el.getBoundingClientRect().bottom - outcome.getBoundingClientRect().top
      : Infinity;
    const reserved = typeof getComputedStyle === 'function'
      ? parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom) || 0 : 0;
    if (both <= window.innerHeight - OUTCOME_TOP_MARGIN - reserved - 16) outcome.scrollIntoView?.({ block: 'start', behavior });
    else el.scrollIntoView?.({ block: 'nearest', behavior });
    if (!reduceMotion.matches) {
      el.classList.remove('save-step-cue');
      void el.offsetWidth; // riavvia l'animazione se era già stata applicata
      el.classList.add('save-step-cue');
    }
  }
  if (!saveAnnounced) {
    saveAnnounced = true;
    setLive($('save-step-live'), lock.mode === 'disabled'
      ? 'Calibration not saved. Write is off for this result.'
      : 'Last step: write the calibration to the controller memory. Until you save, it should be lost when the controller turns off.');
  }
}

function syncSaveReminder() {
  const show = unsaved && !saveStepInView && !activeModalEl();
  $('save-reminder').classList.toggle('hidden', !show);
}

function goToSaveStep() {
  const el = $('banner-unsaved');
  el.scrollIntoView?.({ block: 'center', behavior: reduceMotion.matches ? 'auto' : 'smooth' });
  const btn = $('btn-flash');
  (btn.disabled ? el : btn).focus?.({ preventScroll: true });
}

// Il promemoria compare solo quando il blocco è fuori vista. Senza
// IntersectionObserver (DOM finto dei test) resta visibile finché si è in
// `unsaved`: meglio un promemoria di troppo che nessuno.
if (typeof IntersectionObserver === 'function') {
  new IntersectionObserver(entries => {
    saveStepInView = entries[entries.length - 1].isIntersecting;
    if (saveStepInView && saveChapter) saveChapter.seen = true;
    syncSaveReminder();
  }, { rootMargin: '-64px 0px 0px 0px' }).observe($('banner-unsaved'));
}

/* --------- esito persistente e blocco di Write (js/ui/outcome.js) --------- */

// Cosa monta ora la RAM del controller, per il blocco di Write: l'ultimo esito
// del centro (Quick o Guided) e l'ultimo del range. Sono indipendenti: un
// Quick riuscito non ripara un range incompleto, e viceversa.
let centerState = null;
let rangeState = null;
const TAB_CENTER_LOCK_KEY = 'sense-center-write-lock-in-tab';
const centerWriteLocks = new Map();
try {
  const previous = tabStore()?.getItem(TAB_CENTER_LOCK_KEY);
  if (previous)
    centerWriteLocks.set(null, { center: null, view: null, reload: true,
      mode: previous === 'guarded' ? 'guarded' : 'disabled', exempt: new Set() });
} catch { /* storage negato: la pagina corrente conserva comunque i blocchi */ }
function syncCenterLockFlag() {
  try {
    if (centerWriteLocks.size) {
      const disabled = [...centerWriteLocks.values()].some(lock => lock.reload
        ? lock.mode !== 'guarded' : writeLockFor({ center: lock.center }).mode === 'disabled');
      tabStore()?.setItem(TAB_CENTER_LOCK_KEY, disabled ? '1' : 'guarded');
    }
    else tabStore()?.removeItem(TAB_CENTER_LOCK_KEY);
  } catch { /* nessun identificativo viene salvato */ }
}
function centerLockFor(key) {
  let found = null;
  for (const [lockKey, lock] of centerWriteLocks) {
    if (lockKey === key) return lock;
    if (lockKey !== null && key !== null) continue;
    if (key !== null && lock.exempt.has(key)) continue;
    found ??= lock;
  }
  return found;
}
function rememberCenterResult(view, key = deviceKey) {
  // Un nuovo risultato completo sostituisce il vecchio solo per lo stesso
  // controller. Su reload non possiamo riconoscere la chiave salata perduta.
  const mode = writeLockFor({ center: view.center }).mode;
  // Una calibrazione completa e verificata sostituisce il risultato ignoto
  // ereditato dal reload; i blocchi espliciti di altri controller restano.
  if (view.center.committed && Number.isFinite(view.center.worst)
    && !['error', 'unverified', 'stalled', 'moved'].includes(view.outcome)) {
    if (centerWriteLocks.get(null)?.reload) centerWriteLocks.delete(null);
  }
  if (mode !== 'allowed' && view.center.outcome !== 'stalled')
    centerWriteLocks.set(key, { center: view.center, view, reload: false, exempt: new Set() });
  else if (mode === 'allowed') {
    centerWriteLocks.delete(key);
    if (key !== null) centerWriteLocks.get(null)?.exempt.add(key);
    else centerWriteLocks.delete(null);
  }
  syncCenterLockFlag();
}
function reapplyCenterWriteLock() {
  const lock = centerLockFor(deviceKey);
  if (!lock) return;
  if (lock.center && lock.view) {
    centerState = lock.center;
    lastCenterView = lock.view;
    showOutcome({ ...lock.view, kind: 'previous-result', center: null,
      title: `Previous result: ${lock.view.title}`,
      lines: ['This result was measured before the controller disconnected. Run the drift test to check its current state.', ...lock.view.lines] });
  } else {
    showOutcome({ kind: 'reminder', tone: 'warn', title: 'Previous result needs checking',
      lines: [lock.mode === 'guarded'
        ? 'Write needs confirmation because a previous result needs checking. Run the drift test before saving.'
        : 'Write is off until a new calibration is measured and checked.'],
      sticks: [], actions: [], repair: false });
  }
}
// Blocchi del range (WS7, vedi setRangeWriteLock): chiave del controller →
// { reason, exempt }. Più di uno: il blocco di A resta sospeso mentre è
// collegato B, e un blocco di B non sostituisce quello di A.
const TAB_RANGE_LOCK_KEY = 'sense-range-write-lock-in-tab';
const rangeWriteLocks = new Map();
try {
  if (tabStore()?.getItem(TAB_RANGE_LOCK_KEY))
    rangeWriteLocks.set(null, { reason: 'reload', exempt: new Set() });
} catch { /* storage negato: i blocchi della pagina corrente restano in memoria */ }
function syncRangeLockFlag() {
  try {
    if (rangeWriteLocks.size) tabStore()?.setItem(TAB_RANGE_LOCK_KEY, '1');
    else tabStore()?.removeItem(TAB_RANGE_LOCK_KEY);
  } catch { /* storage negato: nessun dato identificativo da salvare */ }
}
let lastCenterView = null;

function currentWriteLock() {
  // Il blocco del range (WS7) sopravvive allo scollegamento e segue il
  // controller; `rangeState` invece è l'esito mostrato e decade col teardown.
  // Si sommano: basta uno dei due per tenere Write spento.
  const rangeWriteLock = rangeLockFor(deviceKey);
  const range = rangeWriteLock
    ? {
      incomplete: !!rangeState?.incomplete || rangeWriteLock === 'incomplete',
      alreadyClosed: !!rangeState?.alreadyClosed || rangeWriteLock !== 'incomplete',
    }
    : rangeState;
  return writeLockFor({
    center: centerState ?? centerLockFor(deviceKey)?.center ?? null,
    centerReload: centerLockFor(deviceKey)?.reload ? centerLockFor(deviceKey).mode : false,
    range,
    poisoned: !!ds5?.poisoned,
    needsPowerCycle: powerCycleApplies(),
  });
}

function updateWriteLock() {
  const lock = currentWriteLock();
  $('btn-flash').disabled = lock.mode === 'disabled';
  // Il blocco di salvataggio segue il blocco di Write: spento, cambia aspetto
  // (chiaro, bordo tratteggiato) e titolo, così la sua evidenza non fa mai
  // sembrare cliccabile un Write bloccato; il motivo resta in #banner-lock.
  $('banner-unsaved').dataset.lock = lock.mode;
  // Invito a salvare nel pannello dell'esito: solo esito buono, non salvato,
  // Write libero. Attributo, non un nuovo innerHTML: il pannello è una live
  // region e riscriverlo lo farebbe annunciare di nuovo.
  $('calib-outcome').dataset.save = saveCtaFor({ view: shownOutcomeView, unsaved, lockMode: lock.mode }) ? 'on' : 'off';
  $('save-step-kicker').textContent = lock.mode === 'disabled' ? 'Not ready to save' : 'Last step';
  $('save-step-title').textContent = lock.mode === 'disabled' ? 'Saving is off for this result' : 'Save it to the controller';
  // Prima → dopo in forma corta (solo la percentuale): il dettaglio dei passi
  // del reticolo è già nel pannello dell'esito subito sopra.
  const pct = text => String(text).split(' · ')[0];
  const numbers = (lastCenterView?.sticks ?? []).filter(r => r.after)
    .map(r => `${r.side} ${r.before ? `${pct(r.before)} → ` : ''}${pct(r.after)}`);
  $('save-step-numbers').textContent = numbers.join('   ·   ');
  $('save-step-numbers').classList.toggle('hidden', numbers.length === 0);
  $('save-reminder-text').textContent = lock.mode === 'disabled'
    ? 'Not saved · Write is off'
    : lock.mode === 'guarded' ? 'Not saved yet · check the result first' : 'Calibration not saved yet';
  $('btn-save-reminder').textContent = lock.mode === 'disabled' ? 'See why' : 'Write to memory';
  const note = $('banner-lock');
  const shown = lock.reasons.filter(r => r.mode === lock.mode);
  if (lock.mode === 'allowed' || !shown.length) {
    note.textContent = '';
    note.classList.add('hidden');
  } else {
    note.textContent = (lock.mode === 'disabled' ? 'Write is off: ' : 'Check before saving: ') + shown.map(r => r.text).join(' ');
    note.classList.remove('hidden');
  }
  return lock;
}

// Pannello #calib-outcome: sostituisce i toast di 6-7 s, che il 26% degli esiti
// affidava a un messaggio che spariva. Resta fino alla calibrazione successiva.
// Uguale a scroll-margin-top di .outcome-card (la topbar fissa).
const OUTCOME_TOP_MARGIN = 80;
let shownOutcomeView = null; // la vista ora nel pannello, per l'invito a salvare
function showOutcome(view) {
  if (view.center) {
    centerState = view.center; lastCenterView = view;
    if (view.kind === 'quick' || view.kind === 'guided' || view.recheck) rememberCenterResult(view);
    // Un nuovo esito del centro (Quick, Guided) l'ha misurato dopo il range:
    // il ricontrollo in attesa non serve più.
    if (!view.recheck) {
      rangeRecheck = null;
      if (rangeState?.centerUnchecked) rangeState = { ...rangeState, centerUnchecked: false };
    }
  }
  if (view.range) rangeState = view.range;
  shownOutcomeView = view;
  noteDiagOutcome(view);
  const el = $('calib-outcome');
  // Altezza di partenza per growBlock: 0 da nascosto, quella a schermo (anche
  // a metà di un'entrata o di un'uscita) se c'era già.
  const fromHeight = el.offsetHeight || 0;
  for (const anim of el.getAnimations?.() ?? []) anim.cancel();
  el.dataset.tone = view.tone;
  el.innerHTML = outcomeHtml(view);
  el.classList.remove('hidden');
  el.scrollIntoView?.({ block: 'nearest', behavior: reduceMotion.matches ? 'auto' : 'smooth' });
  // Un pannello più alto dello spazio libero (su telefono, con l'avviso
  // telemetria aperto) veniva allineato dall'alto e lasciava le azioni, cioè
  // le uscite (Guided, recovery), sotto l'avviso. Allora si porta in vista la
  // riga delle azioni: il titolo resta a uno scroll di distanza.
  const actions = el.querySelector?.('.outcome-actions');
  if (actions && typeof getComputedStyle === 'function') {
    const reserved = parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom) || 0;
    const room = window.innerHeight - OUTCOME_TOP_MARGIN - reserved;
    if (el.getBoundingClientRect().height > room)
      actions.scrollIntoView({ block: 'nearest', behavior: reduceMotion.matches ? 'auto' : 'smooth' });
  }
  // Solo ora, a scroll già deciso sulla geometria finale: scrollIntoView
  // fissa la destinazione alla chiamata, e l'altezza animata parte dopo.
  growBlock(el, fromHeight);
  updateWriteLock();
}

function clearOutcome() {
  shownOutcomeView = null;
  const el = $('calib-outcome');
  el.dataset.save = 'off';
  // L'uscita (lo spazio che si richiude) è in CSS, .outcome-card.hidden; il
  // contenuto resta finché dura, poi il blocco è display:none e vuoto.
  for (const anim of el.getAnimations?.() ?? []) anim.cancel();
  if (!el.classList.contains('hidden')) el.classList.add('hidden');
  if (typeof el.animate === 'function' && !reduceMotion.matches) {
    clearTimeout(clearOutcome.timer);
    clearOutcome.timer = setTimeout(() => { if (el.classList.contains('hidden')) el.innerHTML = ''; }, motionMs('--motion-base', 240));
  } else {
    el.innerHTML = '';
  }
}

/* --------- movimento dei blocchi nel flusso --------- */

// Durate e curve stanno in css/style.css (:root, --motion-*/--ease-*): qui
// si leggono, così la scala resta una sola.
function motionToken(name, fallback) {
  if (typeof getComputedStyle !== 'function') return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}
function motionMs(name, fallback) {
  const value = motionToken(name, '');
  const n = parseFloat(value);
  if (!Number.isFinite(n)) return fallback;
  return /ms$/.test(value) ? n : n * 1000;
}

// Con un modale aperto o in chiusura la pagina sotto è coperta: quello che
// cambia lì è già al suo posto quando lo scrim svanisce, e animarlo sarebbe
// un secondo movimento sotto il primo.
function pageCovered() {
  return [...document.querySelectorAll('.modal')].some(m => !m.classList.contains('hidden'));
}

// Il pannello dell'esito apre il suo spazio invece di spingere giù la pagina
// di colpo, e un nuovo esito al posto di uno vecchio cambia altezza senza
// salti, con il contenuto nuovo in dissolvenza. WAAPI e non @starting-style:
// chi chiama misura la geometria finale per lo scroll prima che parta.
// Reduced motion: solo la dissolvenza.
function growBlock(el, fromHeight) {
  if (typeof el.animate !== 'function' || typeof getComputedStyle !== 'function' || pageCovered()) return;
  const fade = { duration: motionMs('--motion-base', 240), easing: motionToken('--ease-out', 'ease-out') };
  const content = [...el.children];
  // Dentro una vista ancora nascosta (esito mostrato durante la connessione)
  // non c'è niente da aprire: entra con la vista.
  if (!el.offsetHeight) return;
  if (reduceMotion.matches) {
    el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: motionMs('--motion-fast', 160), easing: 'ease' });
    return;
  }
  const to = el.offsetHeight;
  const layout = { duration: motionMs('--motion-layout', 280), easing: motionToken('--ease-layout', 'ease-out') };
  if (fromHeight <= 0) {
    const cs = getComputedStyle(el);
    el.animate([
      { height: '0px', paddingTop: '0px', paddingBottom: '0px', marginBottom: '0px', opacity: 0 },
      { height: `${to}px`, paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, marginBottom: cs.marginBottom, opacity: 1 },
    ], layout);
  } else if (fromHeight !== to) {
    el.animate([{ height: `${fromHeight}px` }, { height: `${to}px` }], layout);
  }
  const shift = motionToken('--motion-shift', '8px');
  for (const child of content)
    child.animate([{ opacity: 0, transform: `translateY(calc(${shift} / 2))` }, { opacity: 1, transform: 'none' }], fade);
}

function runOutcomeAction(action) {
  if (action === 'guided') $('btn-wizard').click();
  else if (action === 'range') $('btn-range').click();
  else if (action === 'quick') $('btn-quick').click();
  else if (action === 'retest') startDriftTest();
  else if (action === 'recovery') openQuickRecovery();
  else if (action === 'restart') rebootController();
  else if (action === 'powered-off') confirmPoweredOff();
  else if (action === 'write') openFlashModal('block');
}

// Modale di Write: le cifre dell'ultimo esito e, se l'esito è peggiore
// dell'inizio o perso, avviso, Cancel col fuoco e una seconda conferma.
function openFlashModal(source = 'block') {
  $('btn-flash-go').disabled = false; // disattivato da doFlash al click precedente
  const lock = updateWriteLock();
  if (lock.mode === 'disabled') { toast(lock.reasons[0].text, 7000); return; }
  if (saveChapter) {
    if (source === 'reminder') saveChapter.reminderOpens += 1;
    else saveChapter.opens += 1;
  }
  const summary = flashSummary(lastCenterView, lock);
  const numbers = $('flash-numbers');
  numbers.innerHTML = summary.numbers.map(line => `<li>${esc(line)}</li>`).join('');
  numbers.classList.toggle('hidden', summary.numbers.length === 0);
  const ack = $('flash-ack');
  ack.checked = false;
  $('flash-warning').classList.toggle('hidden', !summary.guarded);
  $('flash-warning-text').textContent = summary.guarded ? `${summary.warnings.join(' ')} Saving makes it permanent.` : '';
  $('btn-flash-go').disabled = summary.guarded;
  $('btn-flash-go').textContent = summary.guarded ? 'Write anyway' : 'Write permanently';
  // Il fuoco va su Cancel quando il risultato è a rischio (meccanismo di WS6).
  $('btn-flash-cancel').toggleAttribute('data-autofocus', summary.guarded);
  openModal('modal-flash');
}

// Segno "calibrazione non salvata in questa scheda" in sessionStorage. Non è
// legato a un controller (non se ne conserva nessun identificativo): dopo un
// ricaricamento dice solo che una calibrazione PUÒ essere ancora attiva.
const TAB_UNSAVED_KEY = 'sense-unsaved-in-tab';
function tabStore() {
  try { return window.sessionStorage ?? null; } catch { return null; }
}
function markTabUnsaved(on) {
  const store = tabStore();
  try {
    if (on) store?.setItem(TAB_UNSAVED_KEY, '1');
    else store?.removeItem(TAB_UNSAVED_KEY);
  } catch { /* storage negato: il banner è solo un promemoria */ }
}
function tabUnsavedFlag() {
  try { return tabStore()?.getItem(TAB_UNSAVED_KEY) === '1'; } catch { return false; }
}

/* --------- scheda in background durante una calibrazione --------- */

const BASE_TITLE = document.title;
let awayDuringOp = false;
function syncBusyTitle() {
  if (document.hidden) {
    if (ops.busy) {
      awayDuringOp = true;
      document.title = rangeSession ? 'Range calibration running…' : 'Calibrating… don’t touch';
    } else if (awayDuringOp) {
      document.title = 'Calibration finished · Sense Calibrator';
    }
    return;
  }
  if (!awayDuringOp) return;
  awayDuringOp = false;
  document.title = BASE_TITLE;
  toast(ops.busy
    ? 'Still calibrating: keep your hands off the sticks.'
    : 'The calibration finished while you were away: the result is on the page.', 6000);
}

async function doFlash() {
  // Guardia e disattivazione sincrone, prima di qualunque await: un doppio
  // click arriva mentre il primo flash è ancora in volo e, senza questo,
  // lancerebbe un secondo ciclo unlock → lock sulla NVS. Il bottone torna
  // attivo solo alla prossima apertura del modale, non nel finally: durante
  // l'animazione di chiusura sarebbe di nuovo cliccabile.
  if (!ds5 || ops.busy || blockedForPowerCycle() || blockedByRangeWriteLock()) return;
  // Blocco di Write (WS5), anche qui e non solo sul bottone: un risultato
  // catastrofico, un asse incollato o un range incompleto non si scrivono mai;
  // uno peggiore dell'inizio solo con la seconda conferma spuntata.
  const lock = currentWriteLock();
  if (lock.mode === 'disabled' || (lock.mode === 'guarded' && !$('flash-ack').checked)) return;
  const controller = ds5;
  const flashDevice = { board: deviceInfo?.board ?? null, fw: deviceInfo?.fwversion ?? null };
  const chapter = saveChapter;
  $('btn-flash-go').disabled = true;
  const op = ops.beginOp();
  diagNote('start', { op: 'flash' });
  closeModal('modal-flash');
  flashing = true;
  if (saveChapter) saveChapter.attempts += 1;
  const attempt = saveChapter?.attempts ?? 1;
  const noteFlash = (error, nv) => {
    const result = flashResultFor(error, nv);
    if (ds5 === controller && ops.isCurrent(op) && saveChapter === chapter && chapter) chapter.lastFlash = result;
    calTimeline.op('flash');
    emitV2(ctx => buildFlashEvent(ctx, { result, nv, attempt, lock: lock.mode }), { device: flashDevice });
  };
  try {
    await controller.flash();
    const nv = await refreshNv(controller);
    const current = ds5 === controller && ops.isCurrent(op);
    // Parola di stato grezza della NVS dopo il flash (verifica hardware H1).
    // Il DualSense reale ha risposto 0x03030201 (locked) dopo un flash.
    // Solo locked/pending_reboot confermano il salvataggio; un timeout della
    // verifica non può trasformarsi in successo per esclusione di unlocked.
    const raw = typeof nv?.raw === 'number' ? `0x${nv.raw.toString(16).padStart(8, '0')}` : 'n/a';
    console.info('[flash] NVS status after flash:', nv?.status ?? null, raw);
    log(`NVS status after flash: ${nv?.status ?? 'n/a'} (raw ${raw}).`);
    if (nv?.status !== 'locked' && nv?.status !== 'pending_reboot') {
      recordEvent('flash', { ok: false, nv: nv?.status ?? null, ...flashDevice });
      noteFlash(null, nv);
      if (!current) return;
      toast(nv?.status === 'unlocked' ? `Save not confirmed: ${NV_UNLOCKED_MESSAGE}`
        : 'Save not confirmed: memory status could not be verified. Keep this calibration unsaved and check the controller before trying again.', 8000, { alert: true });
      log(`Flash not confirmed: NVS ${nv?.status ?? 'unknown'}.`);
      return;
    }
    recordEvent('flash', { ok: true, nv: nv?.status ?? null, ...flashDevice });
    noteFlash(null, nv);
    if (!current) return;
    savedThisLoad = true;
    closeSaveChapter('saved');
    setUnsaved(false);
    markTabUnsaved(false);
    centerWriteLocks.delete(deviceKey);
    if (centerWriteLocks.get(null)?.reload) centerWriteLocks.delete(null);
    syncCenterLockFlag();
    centerState = null;
    if (nv?.status === 'pending_reboot') {
      toast('Saved. The controller needs a restart: use the "Restart" button.', 5000);
    } else {
      toast('Calibration saved to the controller’s memory.');
    }
    log('Flash complete.');
  } catch (error) {
    // Anche qui si rilegge lo stato: un unlock riuscito seguito da un lock
    // fallito lascia la NVS aperta, e il chip deve dirlo (e bloccare Quick).
    const nv = await refreshNv(controller);
    recordEvent('flash', { ok: false, nv: nv?.status ?? null, err: String(error.message || error).slice(0, 120), ...flashDevice });
    noteFlash(error, nv);
    if (ds5 !== controller || !ops.isCurrent(op)) return;
    if (error.nvUnknown) toast(NV_UNKNOWN_MESSAGE, 8000, { alert: true });
    else toast(`Error while saving: ${error.message}`, 5000, { alert: true });
    log(`Flash error: ${error.message}`);
  } finally {
    if (ds5 === controller && ops.isCurrent(op)) flashing = false;
    ops.endOp(op);
    if (ds5 === controller) syncBusyTitle();
  }
}

/* ============================== calibrazione rapida ============================== */

let quickPreflightBlocked = false;
// Partenza già centrata: il prossimo "Calibrate anyway" passa force a runQuick.
let quickForceNext = false;
// Stesso principio per Guided: "Calibrate anyway" su stick già centrati.
let wizardForceNext = false;
// Guided da uno stick oltre refRadius (farStart): "Try anyway" prosegue.
let wizardFarForceNext = false;
// Partenza dentro il raggio di Quick (oltre un passo, sotto il 15%): il wizard
// non manda nulla e propone Quick; il secondo Start ("Try Guided anyway")
// procede. Stesso schema della partenza lontana.
let wizardQuickForceNext = false;
// Controller (chiave salata, null se illeggibile) su cui Guided è già fallito
// in questa pagina partendo lontano (o fermato con uno stick bloccato vicino
// al bordo). Solo in memoria, mai persistito: decide solo il testo di F1.
const wizardFarFailures = new Map();
function noteWizardFarFailure(w, { stuck = false, after = null } = {}) {
  if (!w) return;
  if (stuck || farStart(w.before).length || (after && farStart(after).length)) {
    wizardFarFailures.set(w.key ?? null, (wizardFarFailures.get(w.key ?? null) ?? 0) + 1);
  }
}
// Recupero opt-in dopo un esito catastrofico (C0-10): una sola passata, con
// force, e comunque dietro la tenuta entro il 15% di runQuick.
let quickRecoveryNext = false;
// Durante uno stallo (WS1) Cancel non chiude il modale: chiede a runQuick di
// abbandonare la passata senza calibEnd. Fuori dallo stallo è ignorato.
let quickStallCancelable = false;
let quickCancelRequested = false;
// Controller con una sessione di calibrazione lasciata aperta (stallo di
// Quick, errore o scollegamento fra calibBegin e calibEnd in Quick o nel
// wizard): nessun comando di calibrazione o scrittura finché non viene
// riavviato. Il blocco segue il CONTROLLER, non l'oggetto DS5: Disconnect +
// Connect, un reload o un replug non lo spengono, la sessione resta aperta nel
// firmware e il prossimo calibBegin, rifiutato, verrebbe "riparato" con un
// calibEnd che committa il parziale (anche 0 campioni) senza consenso.
// Si toglie SOLO con un Restart inviato o con la conferma esplicita di uno
// spegnimento: la pagina non distingue uno spegnimento da uno stacco.
//
// Un blocco per controller, come rangeWriteLocks: chiave salata del seriale →
// { controller, reload, exempt }. Prima era uno slot solo, e un blocco messo
// su B sostituiva quello di A: A → B → A (entrambi con una sessione aperta)
// ritrovava Write abilitato su A. Un controller diverso (due seriali noti e
// diversi) non eredita il blocco di un altro, ma quel blocco NON decade: resta
// sospeso e torna quando si ricollega il suo controller. Un seriale
// illeggibile conta come lo stesso controller: un blocco senza chiave vale per
// tutti, salvo i controller che hanno poi dimostrato il proprio riavvio
// (`exempt`), e un controller senza seriale leggibile non toglie i blocchi con
// chiave (potrebbe non essere il loro controller).
//
// Il segno in sessionStorage non porta nessun identificativo (la chiave è
// salata per pagina e non si salva): dice solo che almeno un controller di
// questa scheda aveva una sessione aperta. Dopo un reload diventa un blocco
// senza chiave, che vale per QUALUNQUE controller finché ciascuno non mostra il
// proprio riavvio; un solo riavvio non libera gli altri, perché il segno non
// dice quanti e quali controller erano bloccati. Il formato è lo stesso di
// prima ('1', una pagina precedente lo legge e lo scrive uguale) e qualunque
// valore non vuoto conta come blocco: un valore sconosciuto (formato futuro,
// dato corrotto) blocca, non sblocca.
const TAB_POWER_CYCLE_KEY = 'sense-power-cycle-in-tab';
function tabPowerCycleFlag() {
  try { return !!tabStore()?.getItem(TAB_POWER_CYCLE_KEY); } catch { return false; }
}
const powerCycleLocks = new Map();
if (tabPowerCycleFlag()) powerCycleLocks.set(null, { controller: null, reload: true, exempt: new Set() });
// Seconda linea di difesa: da quando questa scheda ha lasciato (o ereditato
// da un reload) una sessione aperta, calibBegin non ripara più una sessione
// rifiutata: fallisce e rimette il blocco. Così una conferma di spegnimento
// sbagliata, o un Restart che non ha riavviato nulla, non committa il parziale.
let repairAllowed = !powerCycleLocks.size;

// Il segno segue la mappa: resta finché c'è almeno un blocco (anche solo
// sospeso per il controller collegato).
function syncPowerCycleFlag() {
  try {
    if (powerCycleLocks.size) tabStore()?.setItem(TAB_POWER_CYCLE_KEY, '1');
    else tabStore()?.removeItem(TAB_POWER_CYCLE_KEY);
  } catch { /* storage negato: resta il blocco in memoria */ }
}

// `key`: chiave letta quando il ciclo è partito (il controller può essersi
// staccato nel frattempo, e teardown azzera deviceKey). Sostituisce solo il
// blocco di quel controller; un nuovo blocco senza chiave riparte senza
// esenzioni (il controller illeggibile potrebbe essere uno di quelli esentati).
// Come è stato tolto l'ultimo blocco di power-cycle, per controller (chiave
// salata, null se illeggibile), solo in memoria: un Range rifiutato subito
// dopo un "I already turned it off" dice che probabilmente non era spento
// del tutto (telemetria v2: i tre avvii rifiutati della build 20261013
// arrivavano dopo un blocco tolto). Il blocco resta quello di sempre.
const powerCycleClearedBy = new Map();
function markPowerCycle(controller, key) {
  // Un blocco nuovo: come era stato tolto il precedente non conta più.
  powerCycleClearedBy.delete(key);
  powerCycleLocks.set(key ?? null, { controller, reload: false, exempt: new Set() });
  diagNote('power-cycle', { lock: 'marked' });
  repairAllowed = false;
  // Il blocco sostituisce il segno provvisorio della sessione in volo: il suo
  // rilascio non deve più togliere nulla.
  sessionGuard = null;
  syncPowerCycleFlag();
  updateWriteLock();
}

// Il blocco che vale per `controller` (con chiave `key`), o null. Vale il
// blocco messo su quello stesso oggetto DS5, quello con la stessa chiave, e
// quelli le cui chiavi non si possono confrontare (una delle due manca:
// prudente), salvo l'esenzione di un blocco senza chiave per un controller che
// ha mostrato il proprio riavvio.
function powerCycleLockFor(controller, key) {
  let found = null;
  for (const [lockKey, lock] of powerCycleLocks) {
    if ((controller && lock.controller === controller) || (lockKey !== null && lockKey === key)) return lock;
    if (lockKey !== null && key !== null) continue;
    if (key !== null && lock.exempt.has(key)) continue;
    found ??= lock;
  }
  return found;
}

// Riavvio mostrato (Restart confermato dallo scollegamento, o spegnimento
// confermato) per il controller `controller`/`key`: toglie SOLO il suo blocco.
// Con la chiave: il blocco con quella chiave decade, e il blocco senza chiave
// smette di valere per lui (resta per gli altri). Senza chiave: decade il
// blocco senza chiave; i blocchi con chiave restano, perché questo potrebbe
// non essere il loro controller.
function clearPowerCycle(reason, controller = ds5, key = deviceKey, how = null) {
  if (!powerCycleLockFor(controller, key)) return;
  if (how) powerCycleClearedBy.set(key, how);
  if (key !== null) {
    powerCycleLocks.delete(key);
    powerCycleLocks.get(null)?.exempt.add(key);
  } else {
    powerCycleLocks.delete(null);
  }
  // Blocchi messi su questo stesso oggetto DS5 sono suoi, qualunque chiave.
  for (const [lockKey, lock] of powerCycleLocks) {
    if (controller && lock.controller === controller) powerCycleLocks.delete(lockKey);
  }
  diagNote('power-cycle', { lock: 'cleared' });
  syncPowerCycleFlag();
  if (powerCycleLockFor(controller, key)) {
    log('Another controller used in this tab still has a calibration pass left open, and this one can’t be told apart from it (its serial number can’t be read): calibration and saving stay blocked.');
  } else {
    log(reason);
  }
  updateWriteLock();
}

// Segno provvisorio di sessione in volo. Si scrive in modo sincrono PRIMA di
// ogni calibBegin (Quick e Guided), non dopo che il ciclo è uscito: un reload o
// una chiusura della scheda a sessione aperta (fra due angoli del wizard, o a
// metà campionamento di Quick) non passa da fail()/catch, e senza il segno la
// pagina nuova partirebbe con repairAllowed = true, cioè con un calibBegin che
// "ripara" il parziale committandolo. Con il segno la pagina nuova torna
// bloccata (reload: true) e non ripara mai. In memoria cambia solo
// repairAllowed: il blocco vero (powerCycleLocks) lo mette chi vede la sessione
// restare aperta. Il rilascio, dopo il calibEnd riuscito di quella sessione o a
// ciclo finito senza blocco, rimette lo stato di prima; dopo un markPowerCycle
// non fa nulla (il segno ora è del blocco).
let sessionGuard = null;
function openSessionGuard() {
  const guard = { repairAllowed, hadFlag: tabPowerCycleFlag() };
  sessionGuard = guard;
  repairAllowed = false;
  try { tabStore()?.setItem(TAB_POWER_CYCLE_KEY, '1'); } catch { /* storage negato: resta repairAllowed = false */ }
  return guard;
}
function releaseSessionGuard(guard) {
  if (!guard || sessionGuard !== guard) return;
  sessionGuard = null;
  repairAllowed = guard.repairAllowed;
  if (!guard.hadFlag && !powerCycleLocks.size) {
    try { tabStore()?.removeItem(TAB_POWER_CYCLE_KEY); } catch { /* niente da togliere */ }
  }
}

// Vale per il controller collegato (vedi powerCycleLockFor).
function powerCycleApplies() {
  return !!ds5 && !!powerCycleLockFor(ds5, deviceKey);
}

// Calibrazione salvabile (Write libero) mai scritta quando il controller si è
// staccato: { key } del controller, chiave salata della pagina (null se il
// seriale non era leggibile). Al ricollegamento dello stesso controller, se
// nessun blocco ha già occupato il pannello, lo dice una volta. Solo in
// memoria: dopo un ricaricamento c'è già #banner-session.
let lostSave = null;
function reapplyLostSave(key) {
  if (!lostSave || lostSave.key !== key) return;
  lostSave = null;
  if (!$('calib-outcome').classList.contains('hidden')) return;
  log('The last calibration on this controller was never written to memory before it disconnected.');
  showOutcome(unsavedLostView());
}

// Al collegamento: se un blocco vale per il controller appena adottato, il
// pannello lo dice subito, con Restart e la conferma di spegnimento.
function reapplyPowerCycle() {
  if (!powerCycleLocks.size) return;
  const lock = ds5 ? powerCycleLockFor(ds5, deviceKey) : null;
  if (!lock) {
    log('A different controller is connected: the open calibration session of the previous one does not apply to it (it still applies to that controller).');
    updateWriteLock();
    return;
  }
  log('This controller may still have a calibration pass left open: restart it before calibrating or saving.');
  showOutcome(powerCycleReminderView({ reload: lock.reload }));
}

function blockedForPowerCycle() {
  if (!powerCycleApplies()) return false;
  toast('Restart the controller (Restart button, or hold PS for 10 s) before calibrating or saving again. Disconnecting it doesn’t count.', 6000);
  return true;
}

// Conferma esplicita di uno spegnimento fatto a mano. Il calibBegin successivo
// resta senza riparazione (repairAllowed): se il controller non era stato
// spento davvero, l'avvio viene rifiutato e il blocco torna, senza commit.
function confirmPoweredOff() {
  if (!powerCycleApplies() || ops.busy) return;
  const ok = confirm('Continue only if you turned the controller off (held PS for 10 s until the light went out, or used Restart) after the calibration pass was left open. Disconnecting or unplugging the cable doesn’t count. Did you turn it off?');
  if (!ok) return;
  calTimeline.op('power-cycle');
  clearPowerCycle('Power-off confirmed by the user: calibration unblocked. A session still open would be refused, never committed.', ds5, deviceKey, 'confirm');
  // Un controller dal seriale illeggibile non toglie i blocchi con chiave
  // (vedi clearPowerCycle): se uno vale ancora, il promemoria resta.
  if (powerCycleApplies()) reapplyPowerCycle();
  else clearOutcome();
}

const QUICK_INTRO = 'Rest the controller on a stable surface and <b>don’t touch the sticks</b>.';
// Dopo una preflight fallita con uno stick che riposa oltre il raggio di Quick
// o al bordo (ultimo test drift): il bottone principale apre Guided o Range.
let quickRouteNext = null;
// Preflight Quick fallite (moving/settled/off-center) per controller (chiave
// salata, null se illeggibile) in questa pagina, mai persistite: dalla seconda
// Guided diventa l'azione primaria. Telemetria v2 build 20261013: 33 dei 58
// preflight erano ripetizioni nella stessa visita, e l'attesa di 8 s non ne ha
// recuperato nessuno.
const quickPreflightFailures = new Map();
// Controller (chiave salata) su cui una passata Quick o un Guided verificati e
// STABILI hanno mostrato la firma "cattura X sinistra" (hasLeftXSignature,
// js/calib/quick-policy.js). Solo in memoria, mai salvata né inviata. Le Quick
// successive su quel controller fanno una passata sola (maxPasses 1): nella
// telemetria ogni passata in più riscriveva lo stesso errore o saltava oltre
// il 15%. Nessun comando nuovo e nessun cambio al blocco di Write.
// Seriale illeggibile (chiave null): né limite né nota. La chiave null vale
// per ogni controller senza seriale, e la nota direbbe "this controller" di
// uno che la firma non l'ha mai mostrata.
// Valore: `noted` = la nota completa (LEFT_X_FOUND_NOTE) è già stata mostrata.
// Si consuma solo quando la si mostra davvero: una firma vista su un percorso
// senza la nota (errore, stallo, scollegamento) la porta nel modale della
// Quick successiva.
const leftXSignatures = new Map();
function noteLeftXSignature(key) {
  if (key == null || leftXSignatures.has(key)) return;
  leftXSignatures.set(key, { noted: false });
}
const leftXCapped = key => key != null && leftXSignatures.has(key);
// La nota completa, se non è ancora stata mostrata per quel controller: chi la
// chiede la mostra subito, quindi qui si consuma.
function takeLeftXNote(key) {
  const entry = key == null ? null : leftXSignatures.get(key);
  if (!entry || entry.noted) return null;
  entry.noted = true;
  return LEFT_X_FOUND_NOTE;
}
const withLeftXNote = (view, key) => {
  const note = takeLeftXNote(key);
  return note ? { ...view, lines: [...view.lines, note] } : view;
};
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

function openQuickModal() {
  resetHandsOff();
  openModal('modal-quick');
}

function openQuickRecovery() {
  if (!calibrationAllowed() || blockedForPowerCycle()) return;
  resetQuickModal();
  quickRecoveryNext = true;
  $('btn-quick-go').textContent = 'Run one pass';
  $('quick-msg').innerHTML = 'One recovery pass, with the same safety checks. <b>Only try it with both sticks fully released</b> and the controller resting on a table.';
  openQuickModal();
}

function cancelQuickCalibration() {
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

/* --------- telemetria locale + upload anonimo (opt-out) --------- */
// localStorage sempre. L'upload è attivo di default: i dati sono anonimi per
// costruzione (mai seriale, ID, IP o fingerprint) e servono ad addestrare
// miglioramenti data-driven dell'algoritmo. '0' esplicito = opt-out persistito.
const CALIB_STORE_KEY      = 'sense-calib-sessions';
const TELEMETRY_CONSENT_KEY = 'sense-telemetry-consent';
const TELEMETRY_NOTICE_KEY = 'sense-telemetry-notice';

// Solo un SecurityError (storage negato dal browser) spegne lo storage per la
// pagina. Prima lo spegneva qualunque eccezione, anche la quota piena: da lì
// `telemetryEnabled()` tornava false e chi aveva scelto di condividere smetteva
// in silenzio, con la casella del consenso ancora spuntata.
let storageAvailable = true;
const STORE_TRIM_ON_QUOTA = 50;
const isSecurityError = error => error?.name === 'SecurityError';
const isQuotaError = error => error?.name === 'QuotaExceededError'
  || error?.name === 'NS_ERROR_DOM_QUOTA_REACHED' || error?.code === 22 || error?.code === 1014;

function storageRead(key, fallback = null) {
  if (!storageAvailable) return fallback;
  try { return localStorage.getItem(key) ?? fallback; }
  catch (error) {
    if (isSecurityError(error)) storageAvailable = false;
    return fallback;
  }
}

// Ultime STORE_TRIM_ON_QUOTA sessioni locali, o un array vuoto se il valore
// salvato non è un array leggibile.
function trimmedSessions(json) {
  try {
    const arr = JSON.parse(json ?? '[]');
    return JSON.stringify(Array.isArray(arr) ? arr.slice(-STORE_TRIM_ON_QUOTA) : []);
  } catch { return '[]'; }
}

function storageWrite(key, value) {
  if (!storageAvailable) return false;
  try { localStorage.setItem(key, value); return true; }
  catch (error) {
    if (isSecurityError(error)) { storageAvailable = false; return false; }
    if (!isQuotaError(error)) return false;
  }
  // Quota piena: si sacrifica lo storico locale delle sessioni (la voce più
  // grande), mai il consenso, e si riprova una volta.
  try {
    if (key === CALIB_STORE_KEY) {
      localStorage.setItem(key, trimmedSessions(value));
    } else {
      localStorage.setItem(CALIB_STORE_KEY, trimmedSessions(localStorage.getItem(CALIB_STORE_KEY)));
      localStorage.setItem(key, value);
    }
    return true;
  } catch (error) {
    if (isSecurityError(error)) storageAvailable = false;
    return false;
  }
}
const telemetryEnabled = () => {
  const value = storageRead(TELEMETRY_CONSENT_KEY);
  return storageAvailable && value !== '0';
};
const noticeSeen = () => storageRead(TELEMETRY_NOTICE_KEY) === '1';

// Finché l'avviso di primo avvio non è stato letto, gli eventi restano in coda
// invece di partire: così l'affermazione "nothing has been sent yet" nel banner
// è vera, e scegliere l'opt-out scarta anche quanto raccolto nel frattempo.
let pendingUploads = [];
const PENDING_MAX = 50;

// Identificativo della SOLA sessione corrente: casuale, generato a ogni
// caricamento di pagina, mai scritto su disco. Serve a ricollegare gli eventi
// di una stessa visita (drift → quick → test di precisione), che altrimenti
// arrivano slegati e rendono impossibile ricostruire un prima/dopo. Non è un
// identificativo di dispositivo né di utente: ricaricare la pagina ne produce
// uno nuovo, quindi due sessioni non sono collegabili tra loro.
const SESSION_ID = (crypto.randomUUID?.() ?? String(Math.random()).slice(2)).slice(0, 8);

// Ogni azione significativa produce un evento locale tipizzato. Il server v1
// riceve solo sessioni quick complete e compatibili con il suo schema stretto;
// gli altri eventi restano nel browser.
function recordEvent(kind, data = {}) {
  recordCalibSession({
    kind,
    t: new Date().toISOString(),
    board: deviceInfo?.board ?? null,
    fw: deviceInfo?.fwversion ?? null,
    ...data,
  });
}

function recordCalibSession(entry) {
  entry.sid = SESSION_ID;
  try {
    let arr = JSON.parse(storageRead(CALIB_STORE_KEY, '[]'));
    // Un valore non-array (null, {}) faceva lanciare `push` a ogni evento:
    // lo storico locale era perso per sempre, in silenzio.
    if (!Array.isArray(arr)) arr = [];
    arr.push(entry);
    storageWrite(CALIB_STORE_KEY, JSON.stringify(arr.slice(-200)));
  } catch { /* storage pieno o negato: la telemetria non è mai bloccante */ }

  if (!telemetryEnabled()) return;
  // Anche con l'avviso già letto in passato: finché quello aggiornato è a
  // schermo (telemetria v2, descrizione nuova) niente parte, così "nothing
  // from this visit has been sent yet" resta vero per chi aveva già detto sì.
  if (!noticeSeen() || noticeOpen) {
    // Copia, non riferimento: l'oggetto sessione viene ancora mutato dopo la
    // registrazione (il catch vi scrive `aborted`/`err`), e accodare il vivo
    // farebbe partire al flush una versione diversa da quella registrata.
    if (pendingUploads.length < PENDING_MAX) pendingUploads.push({ ...entry });
    return;
  }
  uploadEvent(entry);
}

// Una sessione di calibrazione va registrata una volta sola, sia che finisca
// bene sia che esploda a metà. Prima veniva registrata solo sul percorso felice:
// le calibrazioni fallite — la classe più informativa per capire quando
// l'algoritmo non funziona — non producevano alcun evento.
const recordedSessions = new WeakSet();
function recordSessionOnce(session) {
  if (recordedSessions.has(session)) return;
  recordedSessions.add(session);
  recordCalibSession(session);
}

// Fuoco-e-dimentica, mai bloccante: un endpoint giù non deve mai far fallire
// una calibrazione. Un 4xx/5xx non viene più registrato come invio riuscito.
function uploadEvent(entry) {
  if (!telemetryEnabled() || noticeOpen) return;
  uploadCalibrationEvent(entry)
    .then(sent => { if (sent) log('Anonymous calibration telemetry sent.'); })
    .catch(error => log(`Anonymous telemetry not sent: ${error.message}`));
}

/* --------- telemetria v2: eventi tipizzati (js/telemetry-v2.js) --------- */
// Stesso consenso di v1, più un livello: `sense-telemetry-scope` è la versione
// della descrizione che la persona ha visto e accettato ("Keep sharing" o una
// casella di condivisione spuntata a mano). Gli eventi v2 partono solo con
// scope ≥ TELEMETRY_SCOPE; prima restano in coda (limitata) mentre l'avviso è
// a schermo, e "Don't share" li scarta. Chi aveva accettato solo v1 rivede
// l'avviso una volta, con il testo nuovo: le categorie nuove (esiti di tutte
// le calibrazioni, salvataggio, rumore a riposo) non sono quelle a cui aveva
// detto sì.
const TELEMETRY_SCOPE_KEY = 'sense-telemetry-scope';
const scopeAccepted = () => Number(storageRead(TELEMETRY_SCOPE_KEY)) >= TELEMETRY_SCOPE;
let noticeOpen = false;
// Il sid v2 (8 cifre esadecimali, contratto) è suo, non SESSION_ID: quello
// finisce nello storico locale (`sense-calib-sessions`), e un codice scritto su
// disco collegherebbe gli eventi inviati a chi ha accesso al browser. Questo
// vive solo in memoria, per un caricamento di pagina.
const V2_SID = [...crypto.getRandomValues(new Uint8Array(4))].map(b => b.toString(16).padStart(2, '0')).join('');
const V2_PENDING_MAX = 24;
const V2_MAX_PER_LOAD = 60;
let v2Seq = 0;
let v2Pending = [];
let v2Chain = Promise.resolve();
let consentEpoch = 0;
// Registro in memoria degli eventi v2 di questa pagina, per il debug
// (window.__senseTelemetryV2) e per i controlli headless: stato 'queued',
// 'sent', 'failed', 'discarded'. Mai persistito.
const v2Outbox = [];
let lastCalibV2 = null; // { seq, diagSeq, committed, claimed, at, owner, epoch }
// Una calibrazione registrata poco prima che `unsaved` si alzi (lo stallo, il
// range completo) apre lei il periodo. Oltre questa finestra l'evento è di
// un'altra storia, per esempio l'esito 'disconnected' di un ciclo orfano
// arrivato dopo il teardown, e il periodo nuovo non lo eredita.
const CALIB_SEED_MS = 5000;

function sendV2(item, { now = false } = {}) {
  const epoch = consentEpoch;
  const go = () => {
    // Una promise già in coda non possiede più il consenso dopo la revoca,
    // anche se la persona lo riattiva prima che quella callback parta.
    if (epoch !== consentEpoch || !telemetryEnabled() || !scopeAccepted() || noticeOpen) {
      item.state = 'discarded';
      return;
    }
    item.state = 'sending';
    return uploadEventV2(item.event)
      .then(sent => { item.state = sent ? 'sent' : 'invalid'; })
      .catch(error => { item.state = 'failed'; log(`Anonymous telemetry v2 not sent: ${error.message}`); });
  };
  // In fila, uno alla volta: al "Keep sharing" la coda parte senza raffiche.
  // `now` (uscita dalla pagina) salta la fila: dopo pagehide le continuazioni
  // delle promise possono non girare più, e fetch keepalive deve partire ora.
  if (now) go();
  else v2Chain = v2Chain.then(go);
}

// Costruisce, valida e invia (o accoda) un evento v2. `build(ctx)` riceve sid,
// seq e la scheda del controller; `device` sovrascrive board/fw quando
// l'evento arriva dopo il teardown (esito 'disconnected'). Con la
// condivisione spenta non costruisce nemmeno l'evento.
// `diagBuild` sostituisce `build` per il report diagnostico quando l'evento
// rimanda ad altri per numero (il `ref` di `save`): lì vale la numerazione del
// report, non quella della telemetria.
function emitV2(build, { device = null, now = false, diag = true, diagBuild = build } = {}) {
  if (diag) diagCalib(diagBuild, device);
  if (!telemetryEnabled() || v2Seq >= V2_MAX_PER_LOAD || v2Seq > 255) return null;
  const ctx = {
    sid: V2_SID,
    seq: v2Seq,
    board: device ? device.board : deviceInfo?.board ?? null,
    fw: device ? device.fw : deviceInfo?.fwversion ?? null,
  };
  const event = build(ctx);
  const error = validateEventV2(event);
  if (error) { log(`Telemetry v2 event dropped: ${error}.`); return null; }
  v2Seq += 1;
  const item = { event, state: 'queued' };
  v2Outbox.push(item);
  if (scopeAccepted() && !noticeOpen) sendV2(item, { now });
  else if (v2Pending.length < V2_PENDING_MAX) v2Pending.push(item);
  else item.state = 'discarded';
  return event;
}

function flushV2(keepSharing) {
  const queued = v2Pending;
  v2Pending = [];
  for (const item of queued) {
    if (keepSharing) sendV2(item);
    else item.state = 'discarded';
  }
}

// Evento di una calibrazione (quick, guided, range): lo lega al periodo "non
// salvato" in corso, o a quello che si apre subito dopo (lo stallo registra la
// sessione prima di alzare `unsaved`).
// Due numerazioni: `seq` è quella della telemetria (null con la condivisione
// spenta), `diagSeq` quella del report diagnostico in corso (null senza
// registrazione). Il periodo le tiene separate, così il `save` di ciascuno
// rimanda a un evento che sta nello stesso flusso.
function emitCalibV2(build, options) {
  const diagEvent = diagCalib(build, options?.device ?? null);
  const event = emitV2(build, { ...options, diag: false });
  noteCalibTimeline(event, build, options);
  const sample = event ?? diagEvent;
  if (!sample) return;
  const owner = options?.controller ?? null;
  const epoch = options?.epoch;
  lastCalibV2 = {
    seq: event ? event.seq : null, diagSeq: diagEvent ? diagEvent.seq : null,
    committed: sample.committed, claimed: false, at: performance.now(), owner, epoch,
  };
  // L'evento di un ciclo orfano resta registrato, ma non si attribuisce al
  // periodo di salvataggio aperto dal controller arrivato dopo.
  if (saveChapter && saveChapter.owner === owner && saveChapter.epoch === epoch) {
    claimCalib(saveChapter, lastCalibV2);
  }
}

function claimCalib(chapter, calib) {
  calib.claimed = true;
  if (calib.seq !== null) {
    chapter.ref = calib.seq;
    chapter.sessions += 1;
  }
  if (calib.diagSeq !== null) {
    chapter.diagRef = calib.diagSeq;
    chapter.diagSessions += 1;
  }
}

// La cronologia della visita (js/telemetry-timeline.js) segue le calibrazioni
// anche con la condivisione spenta: se la persona la riaccende dal footer,
// sinceCalS non deve dire "nessuna calibrazione" quando c'è stata. Senza
// evento inviato il builder gira solo per leggere tipo e commit. L'esito di un
// ciclo orfano, arrivato quando è già collegato un altro controller, non è
// una calibrazione di questo.
function noteCalibTimeline(event, build, options) {
  const owner = options?.controller ?? null;
  if (ds5 && owner && owner !== ds5) return;
  let probe = event;
  if (!probe) {
    try { probe = build({ sid: '00000000', seq: 0, board: null, fw: null }); } catch { return; }
  }
  calTimeline.calibration({ type: probe?.type, committed: probe?.committed, ref: event ? event.seq : null }, performance.now());
}

/* --------- periodo "non salvato": si salva davvero? --------- */
// Si apre quando `unsaved` passa a vero e si chiude con un Write riuscito
// ('saved'), uno scollegamento ('disconnected', il teardown abbassa `unsaved`)
// o l'uscita dalla pagina ('left', via pagehide: best effort, un evento che
// non arriva il report lo conta come esito ignoto). Conta cosa è successo nel
// mezzo: aperture del modale di Write (dal blocco o dal promemoria), Cancel,
// tentativi e l'ultimo esito, e se il blocco è mai stato in vista.
let saveChapter = null;
let savedThisLoad = false;

function openSaveChapter() {
  if (saveChapter) return;
  const seed = lastCalibV2 && !lastCalibV2.claimed && lastCalibV2.committed
    && lastCalibV2.owner === ds5 && lastCalibV2.epoch === ops.epoch
    && performance.now() - lastCalibV2.at <= CALIB_SEED_MS ? lastCalibV2 : null;
  saveChapter = {
    owner: ds5,
    epoch: ops.epoch,
    startedAt: performance.now(),
    ref: null, sessions: 0, diagRef: null, diagSessions: 0,
    opens: 0, reminderOpens: 0, cancels: 0, attempts: 0,
    lastFlash: null,
    seen: saveStepInView,
  };
  if (seed) claimCalib(saveChapter, seed);
}

function closeSaveChapter(result, { now = false } = {}) {
  const chapter = saveChapter;
  if (!chapter) return;
  saveChapter = null;
  const lock = currentWriteLock();
  const data = { ...chapter, result, lock, waitMs: performance.now() - chapter.startedAt };
  emitV2(ctx => buildSaveEvent(ctx, data), {
    now,
    diagBuild: ctx => buildSaveEvent(ctx, { ...data, ref: chapter.diagRef, sessions: chapter.diagSessions }),
  });
}

/* --------- rumore a riposo (js/calib/rest-noise.js) --------- */
// Solo con la pagina visibile, un controller collegato, nessuna calibrazione,
// flash o modale in corso e la condivisione non negata. Al massimo
// REST_DEFAULTS.maxPerLoad riassunti per caricamento, uno per finestra di
// 30 s; i campioni restano nel collettore, esce solo il riassunto.
const restNoise = createRestNoiseCollector();
let restSlowCheckAt = -Infinity;
let restSlowBlocked = false;
function restNoiseAllowed(now) {
  // Con un blocco di power-cycle la sessione di centro può essere ancora
  // aperta nel firmware e i valori in un altro riferimento: non si raccoglie.
  if (!ds5 || document.hidden || ops.busy || flashing || rangeSession || rangeCheck || powerCycleApplies()) return false;
  // Modali (DOM) e consenso (localStorage): a 250 report/s basta
  // ricontrollarli ogni 200 ms.
  if (now - restSlowCheckAt > 200 || now < restSlowCheckAt) {
    restSlowCheckAt = now;
    restSlowBlocked = !!activeModalEl() || !telemetryEnabled();
  }
  return !restSlowBlocked;
}
function restState() {
  if (unsaved || tabUnsavedFlag()) return 'unsaved';
  return savedThisLoad ? 'saved' : 'none';
}
function feedRestNoise(now) {
  if (restNoise.done) return;
  if (!restNoiseAllowed(now)) {
    if (restNoise.samples) restNoise.reset();
    return;
  }
  const summary = restNoise.push(sticks, now, { drift: !!driftTest });
  if (!summary) return;
  const timing = calTimeline.rest(now);
  emitV2(ctx => buildRestEvent(ctx, { summary, drift: summary.drift, state: restState(), discarded: summary.discarded, timing }));
}

/* --------- rilasci (js/calib/landing.js) --------- */
// Dove si ferma ogni stick dopo un rilascio, dagli stessi input report.
// Solo con un controller, nessuna calibrazione, flash o range in corso e la
// condivisione non negata; i modali non contano (il test di precisione fa
// proprio dei rilasci). Restano in memoria (calTimeline) e partono riassunti
// nell'evento `landing`: al più due per caricamento, a 20 rilasci dopo una
// calibrazione e all'uscita dalla pagina.
const calTimeline = createCalTimeline();
const landingDetector = createLandingDetector();
let landingSlowCheckAt = -Infinity;
let landingSlowBlocked = false;
function landingAllowed(now) {
  if (!ds5 || ops.busy || flashing || wizard || rangeSession || rangeCheck || powerCycleApplies()) return false;
  if (now - landingSlowCheckAt > 200 || now < landingSlowCheckAt) {
    landingSlowCheckAt = now;
    landingSlowBlocked = !telemetryEnabled();
  }
  return !landingSlowBlocked;
}
function feedLandings(now) {
  if (!landingAllowed(now)) {
    landingDetector.reset();
    return;
  }
  for (const landing of landingDetector.push(sticks, lastStickReportAt ?? now)) {
    if (calTimeline.landing(landing, landing.t)) emitLandings('count');
  }
}
function emitLandings(trigger, { now = false } = {}) {
  const pending = calTimeline.pending(trigger, performance.now());
  if (!pending) return;
  // Non nel report diagnostico: lì i rilasci ci sono già, uno per uno.
  if (emitV2(ctx => buildLandingEvent(ctx, pending), { now, diag: false })) calTimeline.sent(trigger);
}

/* --------- contatto instabile (js/calib/contact-fault.js) --------- */
// Un asse che a riposo salta fra due livelli: spazzola del potenziometro
// sporca o consumata, che la calibrazione non può correggere. Osservato dagli
// stessi input report finché il controller è collegato e nessuna
// calibrazione, flash, wizard o range è in corso (lì gli stick si muovono o il
// riferimento cambia). Non dipende dal consenso: resta nella pagina, nessun
// dato esce (solo un evento locale). Il difetto va e viene, quindi le prove
// restano per tutta la connessione e si azzerano solo allo stacco.
const contactFault = createContactFaultDetector();
let contactFaultShown = '';
function contactFaultAllowed() {
  return !!ds5 && !ops.busy && !flashing && !wizard && !rangeSession && !rangeCheck;
}
function feedContactFault(now) {
  if (!contactFaultAllowed()) {
    contactFault.reset();
    return;
  }
  const changed = contactFault.push(sticks, lastStickReportAt ?? now);
  if (!changed.length) return;
  for (const f of changed) {
    recordEvent('contact-fault', { stick: f.stick, axis: f.axis, windows: f.windows, jumps: f.jumps, jumpLsb: f.jumpLsb, spanLsb: f.spanLsb });
  }
  renderContactFault();
}
function renderContactFault() {
  const el = $('contact-fault');
  const view = contactFaultView(contactFault.findings());
  // Si riscrive solo quando il testo cambia (conferma o ampiezza cresciuta):
  // è una regione live e ripetere lo stesso testo verrebbe riletto.
  const html = view?.html ?? '';
  if (html === contactFaultShown) return;
  contactFaultShown = html;
  el.innerHTML = html;
  el.classList.toggle('hidden', !view);
  // Il riquadro non è una regione live (si rileggerebbe tutto a ogni crescita
  // dell'ampiezza): si annuncia solo il titolo, quando cambia.
  setLive($('contact-fault-live'), view?.title ?? '');
}
function clearContactFault() {
  contactFault.clear();
  renderContactFault();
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

// L'esito finale va nel pannello persistente (js/ui/outcome.js), compresi gli
// esiti di WS1 ('catastrophic', 'moved', 'stalled'): a 15% o più nessun
// percorso suona come un successo e Write è disabilitato. runQuick riceve il
// controller catturato, non più il `ds5` globale (niente `liveController`).

// UI della calibrazione rapida: l'algoritmo è runQuick (js/calib/quick.js),
// qui restano `busy`, modale, messaggi, toast, telemetria e stato non salvato.
async function quickCalibrate({ anyway = false } = {}) {
  if (!ds5 || ops.busy || blockedForPowerCycle()) return;
  if (quickRouteNext && !anyway) {
    const route = quickRouteNext;
    resetQuickModal();
    closeModal('modal-quick');
    runOutcomeAction(route);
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
  const quickDevice = { board: deviceInfo?.board ?? null, fw: deviceInfo?.fwversion ?? null };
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
      repairStaleSession: repairAllowed,
      onSession: state => {
        if (state === 'opening') guard = openSessionGuard();
        else { releaseSessionGuard(guard); guard = null; }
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
      meta: { board: deviceInfo?.board ?? null, fw: deviceInfo?.fwversion ?? null },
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
    if (outcome !== 'preflight') quickPreflightFailures.delete(controllerKey ?? null);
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
        ? (quickPreflightFailures.get(controllerKey ?? null) ?? 0) + 1 : 0;
      if (failures) quickPreflightFailures.set(controllerKey ?? null, failures);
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
    if (!run?.needsPowerCycle) releaseSessionGuard(guard);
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

/* ============================== wizard guidato ============================== */

// Posizioni del bersaglio: nel diagramma (coordinate SVG) e nei mini
// quadranti live (direzione normalizzata, ~angolo a piena corsa).
const WIZARD_CORNERS = [
  { label: 'to the top left', x: 26, y: 26, tx: -0.7, ty: -0.7 },
  { label: 'to the top right', x: 94, y: 26, tx: 0.7, ty: -0.7 },
  { label: 'to the bottom left', x: 26, y: 94, tx: -0.7, ty: 0.7 },
  { label: 'to the bottom right', x: 94, y: 94, tx: 0.7, ty: 0.7 },
];

// Stato del wizard (null fuori dalla procedura). `phase`:
//   'intro'  → Start: stick fermi, misura di partenza, calibBegin
//   'ref'    → sessione aperta, si attende il punto di riposo di riferimento
//   'corner' → angolo `corner` mostrato; Continue = gate + calibSample
//   'done'   → calibEnd fatto, confronto prima/dopo a schermo
// `step` guida i puntini (0 intro, 1–4 angoli, 5 fatto) ed è il passo
// registrato se la procedura si rompe.
let wizard = null;
// Ultimo confronto prima/dopo del wizard: lo legge il pannello dell'esito (WS5).
let lastWizardComparison = null;

function wizardSetDots(step) {
  [...$('wizard-dots').children].forEach((dot, i) => {
    dot.className = i < step ? 'done' : i === step ? 'active' : '';
  });
}

function wizardShowCorner(i, note = '') {
  const c = WIZARD_CORNERS[i];
  $('wizard-diagram').classList.remove('hidden');
  $('wizard-line').setAttribute('x2', c.x);
  $('wizard-line').setAttribute('y2', c.y);
  $('wizard-target').setAttribute('cx', c.x);
  $('wizard-target').setAttribute('cy', c.y);
  $('wizard-msg').innerHTML = (note ? `${note}<br>` : '')
    + `Push <b>both sticks ${c.label}</b>, all the way into the corner (diagonally, not just sideways or up/down), then release them.<br>`
    + 'When they’ve returned to the center, press <b>Continue</b>.';
  // mini quadranti live: l'utente vede dove sta puntando davvero,
  // anche con la calibrazione attuale sballata
  $('wizard-live').classList.remove('hidden');
  dialWizL.target = { x: c.tx, y: c.ty };
  dialWizR.target = { x: c.tx, y: c.ty };
}

function wizardHideLive() {
  $('wizard-live').classList.add('hidden');
  dialWizL.target = null;
  dialWizR.target = null;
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

const WIZARD_SIDE_INDEX = { left: 0, right: 1 };
function wizardSticksPhrase(sides, values) {
  const what = sides.length === 2 ? 'Both sticks' : `The ${sides[0]} stick`;
  const nums = sides.map(side => Math.round(values[WIZARD_SIDE_INDEX[side]] * 100));
  const amount = nums.length === 2 && nums[0] !== nums[1] ? `${nums[0]}% and ${nums[1]}%` : `${Math.max(...nums)}%`;
  return { what, amount, verb: sides.length === 2 ? 'stay' : 'stays', settle: sides.length === 2 ? 'settle' : 'settles' };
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

// Punto di riposo di riferimento, preso a sessione aperta (stesso frame dei
// campioni). Serve anche con l'uscita esplicita: è il centro del raggio largo
// dell'uscita, che non toglie mai il controllo di posizione.
async function wizardCaptureRef(w, ensure, isCancelled) {
  const btn = $('btn-wizard-next');
  btn.textContent = 'Waiting…';
  $('wizard-msg').innerHTML = 'Keep your hands off the sticks: measuring where they rest…';
  const { center: ref, diagnosis } = await captureRestReferenceDetailed(stickSource, pageClock, { escaped: w.escaped, isCancelled });
  ensure();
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
  btn.textContent = 'Continue';
  wizardSetDots(1);
}

async function wizardSampleCorner(w, ensure, isCancelled) {
  const btn = $('btn-wizard-next');
  const i = w.corner;
  btn.textContent = 'Waiting…';
  $('wizard-msg').innerHTML = 'Waiting for both sticks to rest…';
  const gate = await gateWizardSample(stickSource, pageClock, {
    tracker: w.tracker, ref: w.ref, tol: w.tol, escaped: w.escaped, isCancelled,
  });
  ensure();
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
  releaseSessionGuard(w.guard);
  w.guard = null;
  w.committed = true;
  setUnsaved(true);
  ensure();
  const measuredAfter = await measureOffset();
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
  }), { device: w.device, controller: w.controller, epoch: w.op?.epoch });
  $('wizard-diagram').classList.add('hidden');
  wizardHideLive();
  // Prima e dopo anche nel pannello persistente (WS5), con lo stesso blocco di
  // Write della rapida (peggiore dell'inizio, ≥15%, asse incollato).
  showOutcome(withLeftXNote(guidedOutcomeView({ before: w.before ?? null, after }, { nvStatus: lastNvStatus }), w.key));
  $('wizard-msg').innerHTML = `${wizardResultHtml(comparison, w.escaped)}<br>The result stays on the page after you close this.`;
  btn.textContent = 'Done';
}

function wizardResultHtml(cmp, escaped) {
  const rows = cmp.sticks.map(s => `${esc(s.name)}: ${esc(s.beforeLabel)} → <b>${esc(s.afterLabel)}</b>`).join('<br>');
  let tail;
  if (!cmp.measured) tail = 'The result could not be measured (the sticks were moving): check it with the drift test.';
  else if (cmp.afterWorst >= QUICK_CATASTROPHIC_PCT) {
    tail = '<b>This result reached the 15% safety ceiling.</b> Don’t write it to memory.'
      + (lastNvStatus === 'locked' ? ' Turn the controller off (hold PS for 10 s), which should discard it.'
        : ' Run Guided again, releasing both sticks fully before each Continue.');
  } else if (cmp.worse) {
    // Il consiglio di spegnere solo con la memoria confermata `locked` (C0-11).
    tail = '<b>This is worse than before.</b> Don’t write it to memory'
      + (lastNvStatus === 'locked' ? ': turn the controller off (hold PS for 10 s), which should discard it.' : '.');
  } else if (cmp.stickWorse?.length) {
    const changes = cmp.stickWorse.map(s => `${esc(s.name.toLowerCase())} stick ${esc(s.beforeLabel)} → ${esc(s.afterLabel)}`).join(', ');
    tail = `<b>Per-stick change: ${changes}.</b> The worst stick improved; check this change with the drift test before saving.`;
  } else if (cmp.axisWorse?.length) {
    // Il raggio può migliorare mentre un asse peggiora: va detto per nome.
    const axes = cmp.axisWorse.map(w => `${esc(w.stick.toLowerCase())} ${w.axis}`).join(', ');
    tail = `<b>Careful: the ${axes} axis moved further from center.</b> Check the result with the drift test before saving.`;
  } else tail = 'Check the result with the drift test.';
  const escapedNote = escaped ? '<br>The rest check was looser for some samples: the result may be less precise.' : '';
  return `Center calibration complete.<br>${rows}<br>${tail}${escapedNote}`;
}

async function wizardNext() {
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
      diagNote('start', { op: 'guided' });
      w.startedAt = performance.now();
      w.device = { board: deviceInfo?.board ?? null, fw: deviceInfo?.fwversion ?? null };
      w.controller = ds5;
      w.key = deviceKey;
      clearOutcome();
      btn.textContent = 'Measuring…';
      $('wizard-msg').innerHTML = 'Keep your hands off the sticks for a moment…';
      // Stick fermi prima di qualunque comando: con un pollice sullo stick
      // non parte nulla e la procedura si può ancora annullare.
      const held = await waitForStable({
        spread: WIZARD_DEFAULTS.spread, holdMs: WIZARD_DEFAULTS.holdMs, timeoutMs: WIZARD_DEFAULTS.timeoutMs, isCancelled,
      });
      ensure();
      if (!held) {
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
      const measured = await measureOffset(1000);
      ensure();
      // Un tocco nel secondo di misura fa esplodere il rumore, e con esso la
      // tolleranza del riferimento: la misura disturbata si rifiuta qui, PRIMA
      // di calibBegin, come uno stick non fermo all'avvio. Nessun comando è
      // partito, la procedura si può ancora annullare.
      const beforeCheck = checkBefore(measured);
      if (!beforeCheck.ok) {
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
        ops.endOp(w.op);
        w.op = null;
        w.controller = null;
        wizardForceNext = true;
        $('btn-wizard-cancel').classList.remove('hidden');
        $('btn-wizard-cancel').textContent = 'Close';
        btn.textContent = 'Calibrate anyway';
        const floor = startWorst < CENTERED_MAX;
        log(`Guided calibration: sticks already ${floor ? 'centered' : 'within one step'}; nothing sent.`);
        $('wizard-msg').innerHTML = floor
          ? `<b>Already centered: nothing was sent.</b> Both sticks read ${esc(formatOffset(startWorst))}, `
            + 'the measurement limit. Guided calibration can only keep them there or move them off-center.'
          : `<b>Already within one step of center: nothing was sent.</b> The worst stick reads ${esc(formatOffset(startWorst))}. `
            + 'Guided calibration is for sticks that are far off-center and often makes a nearly centered stick worse. '
            + 'For the last step, close this and run <b>Quick calibration</b> again.';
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
          && (quickPreflightFailures.get(w.key ?? null) ?? 0) < 2) {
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
        ops.endOp(w.op);
        w.op = null;
        w.controller = null;
        wizardFarForceNext = true;
        const repeat = wizardFarFailures.has(w.key ?? null);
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
      const repair = repairAllowed;
      w.guard = openSessionGuard();
      w.beginSent = true;
      const begun = await w.controller.calibBegin({ repair });
      w.sessionOpen = true;
      // La riparazione di una sessione rimasta aperta può aver committato:
      // la RAM è già cambiata.
      if (begun?.committed) {
        w.committed = true;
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
        }), { device: w.device ?? null, controller: w.controller, epoch: w.op?.epoch });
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
    else releaseSessionGuard(w.guard);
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
// Solo lo stile: `hidden` resta com'è. Riscrivere className lo toglieva, e dopo
// "Try anyway" il Cancel ricompariva a sessione aperta, dove non fa nulla.
function wizardResetButtons() {
  const btn = $('btn-wizard-next');
  btn.classList.remove('btn-secondary');
  btn.classList.add('btn', 'btn-primary');
  btn.setAttribute('data-autofocus', '');
  const cancel = $('btn-wizard-cancel');
  cancel.classList.remove('btn-primary');
  cancel.classList.add('btn', 'btn-ghost');
  cancel.removeAttribute('data-autofocus');
}

// Uscita esplicita per uno stick che non torna mai allo stesso punto: dopo
// `escapeAfter` timeout, con conferma, registrata in locale. Allarga il
// controllo di posizione a un raggio fisso (WIZARD_DEFAULTS.escapeLsb) attorno
// al riferimento, senza toglierlo: un pollice fermo sull'angolo o sul bordo
// resta fuori. La finestra stabile resta obbligatoria.
function wizardEscape() {
  const w = wizard;
  if (!w || w.escaped || w.running || w.timeouts < WIZARD_DEFAULTS.escapeAfter) return;
  const go = confirm('Continue with a looser check of where the sticks rest? Use this only if your stick never '
    + 'settles at exactly the same point. Each sample still waits for the sticks to be still and close to where they '
    + 'rested, so keep your hands off them, but the result may be less precise.');
  if (!go) return;
  w.escaped = true;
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
  markPowerCycle(w.controller, w.key);
  // v2: stesso evento di prima (`error`, sessione aperta); il contratto non
  // ha un esito "stopped" e cambiarlo richiede la copia nel servizio.
  emitCalibV2(ctx => buildGuidedEvent(ctx, {
    outcome: 'error', committed: !!w.committed, needsPowerCycle: true,
    step: w.step, before: w.before, after: null, timeouts: w.timeouts,
    escaped: w.escaped, durMs: performance.now() - w.startedAt,
  }), { device: w.device, controller: w.controller, epoch: w.op?.epoch });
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

function openWizard() {
  if (!ds5 || ops.busy || blockedForPowerCycle()) return;
  cancelDriftTest();
  wizard = {
    phase: 'intro', step: 0, corner: 0,
    op: null, controller: null, before: null, ref: null, tol: null, tracker: null,
    samples: 0, timeouts: 0, timeoutsAtStep: 0, cornerMisses: 0, cornerMissesAtStep: 0, lastWhy: null, stuck: false,
    escaped: false, committed: false, sessionOpen: false, guard: null, farPending: false, quickPending: false,
    running: false, reported: false, beginSent: false, startedAt: null, device: null,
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
  $('wizard-msg').innerHTML = 'This re-centers the sticks by measuring where they rest after each move. Once it starts, keep this page open and the controller connected. If a step keeps failing, <b>Stop</b> ends it without applying a partial calibration; the controller then needs a restart.';
  $('btn-wizard-next').textContent = 'Start';
  $('btn-wizard-cancel').classList.remove('hidden');
  $('btn-wizard-cancel').textContent = 'Cancel';
  resetHandsOff();
  openModal('modal-wizard');
}

/* ============================== range ============================== */

let rangeSession = null; // { startTs, tracker, controller, op }
let rangeOpening = null; // begin inviato o in volo: anche un reload deve restare bloccato
let rangeClosing = null; // rangeEnd in volo: pagehide/stacco deve emettere subito una sola uscita
// Verifica dopo un rangeEnd riuscito: { tracker, result }. Nessun comando HID.
let rangeCheck = null;
let rangeOp = null; // token di ops: la sessione range occupa il controller fino a finishRange
// Avvii range rifiutati per controller (chiave salata, null se illeggibile) in
// questa pagina: dal secondo il pannello dice che riavviare non è bastato.
const rangeStartRefusals = new Map();
const RANGE_MSG_HTML = $('range-msg').innerHTML;

// Scrittura in memoria disattivata dopo un range chiuso incompleto ("Finish
// anyway"), già chiuso (code 3: il range in RAM è ignoto) o fallito dopo un
// possibile commit (C0-15). L'unico modo di toglierlo è un range completo che
// sostituisce quello in RAM. Non decade allo scollegamento: se il range in RAM
// sopravviva a uno stacco USB senza spegnimento è H11, non verificato, e un
// ricollegamento che riabilitasse Write porterebbe il range incompleto in NVS
// (aggirando H8). Neppure lo spegnimento lo toglie: l'app non distingue uno
// spegnimento da uno stacco, e che lo spegnimento annulli il range è H10.
// Per questo la UI non presenta mai il ricollegamento come via d'uscita.
// Il blocco segue il controller che l'ha prodotto tramite la sua chiave in
// `rangeWriteLocks`, hash salato del seriale (vedi localDeviceKey), mai il
// seriale in chiaro. Se uno dei due seriali non è leggibile il controller che
// si collega è trattato come lo stesso (prudente). Un controller diverso (due
// seriali noti e diversi) non lo eredita, ma il blocco NON decade: resta
// sospeso, come il blocco di power-cycle, e torna quando si ricollega il
// controller che l'ha prodotto. Prima veniva cancellato, e A → B → A
// riabilitava Write sul range incompleto di A. Il flag in sessionStorage non
// conserva la chiave salata: dopo reload il blocco vale prudenzialmente per
// tutti finché un Range completo non conferma il risultato. `rangeWriteLocks`
// è dichiarato accanto a `centerState`:
// currentWriteLock lo legge.
// Chiave locale del controller collegato (null se il seriale non è leggibile).
let deviceKey = null;

// Sale casuale per pagina: la chiave non è confrontabile tra pagine né
// riconducibile al seriale, e non esce mai dal browser.
const DEVICE_KEY_SALT = crypto.getRandomValues?.(new Uint8Array(16)) ?? null;

async function localDeviceKey(rawSerial) {
  const serial = String(rawSerial ?? '').replace(/\0/g, '').trim();
  if (!serial || !DEVICE_KEY_SALT || !crypto.subtle) return null;
  try {
    const text = new TextEncoder().encode(serial);
    const buf = new Uint8Array(DEVICE_KEY_SALT.length + text.length);
    buf.set(DEVICE_KEY_SALT);
    buf.set(text, DEVICE_KEY_SALT.length);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
    return Array.from(digest.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

function rangeLockMessage(reason) {
  const off = lastNvStatus === 'locked'
    ? ' Turning the controller off (hold PS for 10 s) should discard the stored range, but Write stays disabled until a complete range calibration.'
    : '';
  if (reason === 'closed') {
    return 'Writing to memory is disabled: the range session had already closed, so the stored range is unknown. '
      + `Repeat the range calibration first.${off}`;
  }
  if (reason === 'error') {
    return 'Writing to memory is disabled: the range calibration failed after it may have changed the controller. '
      + 'If the session may still be open, turn the controller off (hold PS for 10 s) before trying again. Repeat the range calibration before writing.';
  }
  if (reason === 'reload')
    return 'Writing to memory is disabled: a previous range session may still be open or incomplete. Turn the controller off (hold PS for 10 s) before trying again, then complete Range calibration before saving.';
  return `Writing to memory is disabled: the range calibration was finished incomplete. Repeat the range calibration.${off}`;
}

// Motivo del blocco che vale per il controller con chiave `key` (null se
// nessuno). Un blocco vale se le chiavi coincidono o se una delle due manca
// (seriale illeggibile: stesso controller, prudente), salvo che quel
// controller abbia poi chiuso un range completo (`exempt`, solo per i blocchi
// senza chiave: vedi setRangeWriteLock). Senza controller collegato
// (deviceKey null) vale qualunque blocco.
function rangeLockFor(key) {
  let found = null;
  for (const [lockKey, lock] of rangeWriteLocks) {
    if (lockKey === key) return lock.reason;
    if (lockKey !== null && key !== null) continue;
    if (key !== null && lock.exempt.has(key)) continue;
    found ??= lock.reason;
  }
  return found;
}

// `key`: il controller a cui il blocco appartiene. finishRange passa la chiave
// letta PRIMA del rangeEnd: se il controller si stacca mentre il rangeEnd è in
// volo, teardown ha già azzerato deviceKey, ma il blocco va registrato lo
// stesso e deve seguire quel controller al ricollegamento.
// `reason` null = un range completo visto su QUEL controller: toglie solo il
// suo blocco. Un blocco senza chiave (range lasciato da un controller dal
// seriale illeggibile, che potrebbe essere questo) smette di valere per questo
// controller ma resta per gli altri. Un controller dal seriale illeggibile non
// toglie i blocchi con chiave: potrebbe non essere il loro controller, e
// toglierli riaprirebbe A → X → A.
function setRangeWriteLock(reason, key = deviceKey) {
  if (reason) {
    rangeWriteLocks.set(key, { reason, exempt: new Set() });
  } else {
    rangeWriteLocks.delete(key);
    if (key !== null) rangeWriteLocks.get(null)?.exempt.add(key);
  }
  syncRangeLockFlag();
  syncRangeLockTitle();
  // Il bottone lo decide il blocco generale di Write (WS5), che include questo:
  // togliere il blocco del range non deve riabilitare Write se un altro motivo
  // (esito catastrofico, asse incollato, sessione da spegnere) lo tiene spento.
  updateWriteLock();
}

function syncRangeLockTitle() {
  const reason = rangeLockFor(deviceKey);
  $('btn-flash').title = reason ? rangeLockMessage(reason) : '';
}

// Al collegamento: un blocco lasciato da un altro controller (entrambi i
// seriali noti e diversi) non vale per questo, ma resta sospeso per il suo;
// altrimenti vale e l'utente viene avvisato che il range incompleto può essere
// ancora attivo.
function reapplyRangeWriteLock(key) {
  if (!rangeWriteLocks.size) return;
  syncRangeLockTitle();
  updateWriteLock();
  const reason = rangeLockFor(key);
  if (!reason) {
    log('A different controller is connected: the range write lock of the previous one does not apply to it (it still applies to that controller).');
    return;
  }
  const msg = 'This controller may still have the incomplete range calibration from before it was disconnected. '
    + rangeLockMessage(reason);
  log(msg);
  toast(msg, 9000);
}

function blockedByRangeWriteLock() {
  const reason = rangeLockFor(deviceKey);
  if (!reason) return false;
  toast(rangeLockMessage(reason), 7000);
  return true;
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
    if (canvas.getAttribute('aria-label') !== stick.dialLabel) canvas.setAttribute('aria-label', stick.dialLabel);
    dial.shortBins = stick.shortBins;
  }
  setLive($('range-help'), view.help);
  $('range-help').hidden = !view.help;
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

function openRange() {
  if (!ds5 || ops.busy || blockedForPowerCycle()) return;
  cancelDriftTest();
  rangeCheck = null;
  rangeIntro = { controller: ds5 };
  const pinned = $('range-intro-pinned');
  pinned.textContent = knownPinned()
    ? 'An axis reads at the very edge. A stick stuck there may never reach the opposite side, so this may be '
      + 'impossible to finish, and turning the controller off would then be the only way out. We haven’t '
      + 'confirmed yet whether Range helps a stick like this: if you are not sure, use Guided calibration instead.'
    : '';
  pinned.classList.toggle('hidden', !knownPinned());
  setRangeIntro(true);
  openModal('modal-range');
}

function cancelRangeIntro() {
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
  }), { device: session.device, controller: session.controller, epoch: session.op.epoch, now });
  recordEvent('range', { aborted: 'disconnected', incomplete: true, committed: !!session.closing });
}

async function startRange() {
  const intro = rangeIntro;
  if (!intro || !ds5 || ds5 !== intro.controller || ops.busy || blockedForPowerCycle()) return;
  rangeIntro = null;
  const controller = ds5;
  const op = ops.beginOp();
  diagNote('start', { op: 'range' });
  rangeOp = op;
  const key = deviceKey;
  const previousLock = rangeWriteLocks.get(key);
  // Centro prima del range, per il ricontrollo: solo un test drift stabile
  // misurato dopo l'ultimo commit (stessa connessione: teardown lo azzera).
  const centerBefore = lastDriftResult && lastDriftResult.unstable !== true && lastDriftCommit === commitSeq
    ? summarizeResult(lastDriftResult) : null;
  rangeRecheck = null;
  const opening = { controller, op, key, startTs: performance.now(),
    device: { board: deviceInfo?.board ?? null, fw: deviceInfo?.fwversion ?? null },
    tracker: null, reported: false, centerBefore };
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
    if (error.maybeReceived) {
      // Begin arrivato al firmware e non accettato (o senza risposta): come un
      // calibBegin rifiutato, un nuovo tentativo senza riavvio verrebbe
      // rifiutato di nuovo (telemetria v2: fino a 4 avvii falliti di fila
      // nella stessa visita). Il blocco di power-cycle ferma Range, Quick,
      // Guided e Write di QUESTO controller finché il riavvio non è provato.
      const refusals = (rangeStartRefusals.get(key) ?? 0) + 1;
      rangeStartRefusals.set(key, refusals);
      markPowerCycle(controller, key);
      if (rangeOpening === opening) rangeOpening = null;
      if (ds5 === controller) {
        closeModal('modal-range');
        log(`Range start failed: ${error.message}`);
        showOutcome(withFirmwareLine(rangeStartFailedView({ error, again: refusals > 1, clearedBy: powerCycleClearedBy.get(key) ?? null }),
          { board: deviceInfo?.board ?? null, fw: deviceInfo?.fwversion ?? null }, true));
      }
      return;
    }
    if (!opening.reported) {
      // Se il comando non è partito, ripristiniamo l'eventuale blocco
      // precedente; un nuovo tentativo fallito non sana un vecchio range.
      if (previousLock) rangeWriteLocks.set(key, previousLock);
      else rangeWriteLocks.delete(key);
      syncRangeLockFlag();
      syncRangeLockTitle();
      updateWriteLock();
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
    if (el.textContent !== hint && (st.complete || ts - lastRangeHint >= RANGE_HINT_MIN_MS)) {
      lastRangeHint = ts;
      setLive(el, hint);
    }
  }

  const done = $('btn-range-done');
  done.disabled = !st.canFinish;
  done.textContent = st.finishAnyway ? 'Finish anyway' : 'Done';
}

async function finishRange() {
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
    }), { device: session.device, controller, epoch: op.epoch });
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
    rangeRecheck = { controller, before: session.centerBefore ?? null, commit: commitSeq };
    showOutcome(rangeOutcomeView({ checking: true }));
    log('Range calibration complete.');
    ops.endOp(op);
    startRangeCheck();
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
const RANGE_EXIT_HINT_SESSION = 'There is no Cancel. Complete every check on both sticks, or turn the controller off (hold PS for 10 s) to leave without finishing.';
const RANGE_EXIT_HINT_CHECK = 'Nothing is sent to the controller now: rotate once to check, or press Skip check.';

function startRangeCheck() {
  $('range-exit-hint').textContent = RANGE_EXIT_HINT_CHECK;
  const tracker = createRangeTracker();
  rangeCheck = { tracker, result: null };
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
  recordEvent('range-check', { circ: check.result, skipped: check.result === null });
  if (check.result) log(`Range check: circularity error L ${check.result[0]}% · R ${check.result[1]}%.`);
  closeModal('modal-range');
  startDriftTest();
}

/* ============================== modali ============================== */

// L'entrata era animata e l'uscita no: il modale spariva di colpo. L'uscita
// ora è simmetrica ma più corta (l'utente ha già deciso), e `display:none`
// arriva solo a animazione finita. Uguale a --motion-fast in css/style.css.
const MODAL_CLOSE_MS = 160;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const closeTimers = new Map();
const modalReturnFocus = new Map();

// Un elemento conta come focalizzabile solo se è davvero visibile: il filtro
// sulla sola classe `.hidden` dell'elemento lasciava passare i bottoni con un
// antenato nascosto (#game-intro, #game-report-actions), e il primo/ultimo
// elemento della trappola poteva essere invisibile.
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

function isShown(el) {
  if (typeof el.checkVisibility === 'function') return el.checkVisibility({ visibilityProperty: true });
  // Senza checkVisibility (browser vecchi, DOM finto dei test): risale gli
  // antenati cercando `.hidden` o l'attributo `hidden`.
  for (let node = el; node && node.classList; node = node.parentNode) {
    if (node.classList.contains('hidden') || node.hidden) return false;
  }
  return true;
}

function visibleFocusables(root) {
  return [...root.querySelectorAll(FOCUSABLE)].filter(el => !el.disabled && isShown(el));
}

function activeModalEl() {
  return [...document.querySelectorAll('.modal[aria-modal="true"]')]
    .find(modal => !modal.classList.contains('hidden') && !modal.classList.contains('closing')) ?? null;
}

// Ripiego del fuoco: il pannello ha tabindex=-1. Serve quando nel modale non
// c'è nulla di attivo (range all'apertura, con Done disabilitato) o quando il
// bottone che aveva il fuoco viene disabilitato o nascosto (rapida e wizard in
// corsa, Start del gioco): senza, il fuoco cadeva su BODY, fuori dal modale.
function focusPanel(modal) {
  const panel = modal.querySelector('.modal-panel');
  (panel ?? modal).focus?.({ preventScroll: true });
}

function focusInitial(modal) {
  // `data-autofocus` vince sul primo elemento: WS5 lo mette su Cancel quando
  // il risultato è a rischio e su Close per una partenza già centrata, e
  // quando è su più elementi vince il primo visibile nell'ordine del DOM
  // (Cancel viene prima di "Calibrate now"). Così la rapida non apre più sul
  // checkbox della telemetria, dove Spazio spegneva la condivisione.
  const preferred = [...modal.querySelectorAll('[data-autofocus]')]
    .find(el => !el.disabled && isShown(el));
  const target = preferred ?? visibleFocusables(modal)[0];
  if (target) target.focus({ preventScroll: true });
  else focusPanel(modal);
}

// Riporta il fuoco nel modale se l'elemento attivo non è più raggiungibile:
// disabilitato, nascosto, o fuori dal modale (BODY dopo un disable).
function keepFocusInModal(modal) {
  const active = document.activeElement;
  const panel = modal.querySelector('.modal-panel');
  if (active && active !== document.body && modal.contains?.(active)
      && (active === panel || (!active.disabled && isShown(active)))) return;
  focusPanel(modal);
}

let focusWatch = null;
function watchModalFocus(modal) {
  focusWatch?.disconnect();
  focusWatch = null;
  if (!modal || typeof MutationObserver !== 'function') return;
  // Il disable del bottone attivo non genera eventi di fuoco affidabili:
  // si osservano gli attributi che lo tolgono di mezzo.
  focusWatch = new MutationObserver(() => {
    if (activeModalEl() === modal) keepFocusInModal(modal);
  });
  focusWatch.observe(modal, { subtree: true, attributes: true, attributeFilter: ['disabled', 'class', 'hidden'] });
}

function updateBackgroundInert() {
  const hasModal = [...document.querySelectorAll('.modal[aria-modal="true"]')]
    .some(modal => !modal.classList.contains('hidden') && !modal.classList.contains('closing'));
  // Anche header e avviso telemetria: sono fuori da main, e senza inert Tab e
  // screen reader potevano raggiungerli sotto il backdrop del modale.
  document.querySelector('header')?.toggleAttribute('inert', hasModal);
  document.querySelector('main')?.toggleAttribute('inert', hasModal);
  document.querySelector('footer')?.toggleAttribute('inert', hasModal);
  $('telemetry-notice')?.toggleAttribute('inert', hasModal);
  // Il promemoria non resta sopra il backdrop di un modale.
  syncSaveReminder();
}

function openModal(id) {
  const el = $(id);
  // riapertura durante la chiusura: annulla il timer, o `hidden` arriverebbe dopo
  clearTimeout(closeTimers.get(el));
  closeTimers.delete(el);
  el.classList.remove('closing', 'hidden');
  // Riaprire un modale già aperto non deve sovrascrivere il punto di ritorno
  // con un elemento del modale stesso.
  if (!modalReturnFocus.has(el)) modalReturnFocus.set(el, document.activeElement);
  updateBackgroundInert();
  watchModalFocus(el);
  // Un frame dopo: il layout del modale appena mostrato deve esistere, o
  // checkVisibility vedrebbe ancora tutto nascosto.
  requestAnimationFrame(() => {
    if (activeModalEl() === el) focusInitial(el);
  });
}

function closeModal(id) {
  const el = $(id);
  if (el.classList.contains('hidden') || closeTimers.has(el)) return;
  el.classList.add('closing');
  closeTimers.set(el, setTimeout(() => {
    closeTimers.delete(el);
    el.classList.remove('closing');
    el.classList.add('hidden');
    updateBackgroundInert();
    const previous = modalReturnFocus.get(el);
    modalReturnFocus.delete(el);
    const another = activeModalEl();
    watchModalFocus(another);
    // Il bottone che l'ha aperto può essere sparito nel frattempo (Write
    // riuscito: passo di salvataggio e invito nel pannello si nascondono).
    // Allora il fuoco va alla scheda del test drift, non al body.
    const gone = previous?.checkVisibility?.() === false && !$('view-device').classList.contains('hidden');
    if (!another) (gone ? $('drift-card') : previous)?.focus?.({ preventScroll: true });
    // Un commit arrivato a modale aperto: il passo di salvataggio si mostra ora.
    if (!another) revealSaveStep();
  }, reduceMotion.matches ? 0 : MODAL_CLOSE_MS));
}

// Chiusura secca: si usa nel teardown (controller scollegato), dove la vista
// sottostante cambia sotto i piedi e animare l'uscita mostrerebbe il salto.
function closeAllModals() {
  game?.close(); // ferma il loop rAF del gioco, non solo la classe .hidden
  sensitivityFinder?.close();
  playtest?.close();
  for (const m of document.querySelectorAll('.modal')) {
    clearTimeout(closeTimers.get(m));
    closeTimers.delete(m);
    m.classList.remove('closing');
    m.classList.add('hidden');
    modalReturnFocus.delete(m);
  }
  watchModalFocus(null);
  updateBackgroundInert();
}

/* ============================== accessibilità ============================== */

// Stato annunciabile derivato dal DOM visivo, in un punto solo: chi aggiorna
// le barre (rapida, range, gioco) e i pallini del wizard continua a scrivere
// solo `style.width` e le classi, e non deve ricordarsi l'ARIA. Un osservatore
// per elemento, nessun lavoro per frame: scatta solo quando cambia qualcosa.
function syncProgressBar(bar) {
  const fill = bar.querySelector('i');
  const pct = Math.round(Number.parseFloat(fill?.style.width) || 0);
  const now = String(Math.max(0, Math.min(100, pct)));
  if (bar.getAttribute('aria-valuenow') !== now) bar.setAttribute('aria-valuenow', now);
}

// I pallini sono aria-hidden: il passo arriva come testo. Pallino 0 = intro,
// 1..5 = i cinque passi della procedura.
const WIZARD_STEPS = 5;
function syncWizardStep() {
  const dots = [...$('wizard-dots').children];
  const active = dots.findIndex(dot => dot.classList.contains('active'));
  const text = active <= 0 ? 'Not started' : `Step ${Math.min(active, WIZARD_STEPS)} of ${WIZARD_STEPS}`;
  const el = $('wizard-step');
  if (el.textContent !== text) el.textContent = text;
}

function watchA11yState() {
  if (typeof MutationObserver !== 'function') return;
  for (const bar of document.querySelectorAll('.progress[role="progressbar"]')) {
    const fill = bar.querySelector('i');
    if (!fill) continue;
    new MutationObserver(() => syncProgressBar(bar)).observe(fill, { attributes: true, attributeFilter: ['style'] });
    syncProgressBar(bar);
  }
  new MutationObserver(syncWizardStep)
    .observe($('wizard-dots'), { subtree: true, attributes: true, attributeFilter: ['class'] });
  syncWizardStep();
}
watchA11yState();

/* ============================== reboot ============================== */

async function rebootController() {
  if (!ds5 || ops.busy) return;
  // Un controller avvelenato non riceve più comandi: il riavvio va fatto a mano.
  if (ds5.poisoned) { toast(POISONED_MESSAGE, 7000); return; }
  if (unsaved && !confirm('You have an unsaved calibration: restarting the controller will lose it. Continue?'))
    return;
  const controller = ds5;
  // Il blocco "sessione aperta" si toglie solo con una prova che il riavvio è
  // avvenuto: la disconnessione HID di QUESTO controller entro pochi secondi
  // dal comando (vedi il listener 'disconnect'). Un invio rifiutato a
  // dispositivo aperto non ha riavviato nulla e il blocco resta. Il segno si
  // mette prima dell'invio: la disconnessione può arrivare prima che reboot()
  // ritorni. Se il riavvio c'è stato ma il blocco restasse per errore, il
  // prossimo calibBegin (senza riparazione) verrebbe rifiutato: mai un commit.
  rebootPending = { controller, at: performance.now() };
  diagNote('start', { op: 'restart' });
  const { sent } = await controller.reboot();
  diagNote('restart', { sent });
  if (sent) calTimeline.op('power-cycle');
  if (ds5 !== controller) {
    toast('Controller restarting: reconnect it once it has powered off.', 5000);
    return;
  }
  if (!sent) {
    rebootPending = null;
    log('Restart not sent: the controller refused the command and is still connected.');
    toast('The restart didn’t reach the controller. Hold PS for 10 s until the light goes out, then turn it on again.', 8000, { alert: true });
    return;
  }
  toast('Restart sent: reconnect the controller once it has powered off.', 5000);
  // la disconnessione fisica arriverà dall'evento hid
}

// Finestra entro cui una disconnessione conta come prova del riavvio.
const REBOOT_DISCONNECT_WINDOW_MS = 5000;
let rebootPending = null; // { controller, at }
function rebootConfirmedBy(controller) {
  const pending = rebootPending;
  if (!pending || pending.controller !== controller) return false;
  rebootPending = null;
  return performance.now() - pending.at <= REBOOT_DISCONNECT_WINDOW_MS;
}

/* ============================== eventi ============================== */

$('btn-connect').addEventListener('click', connect);
// Disconnect chiede conferma come Restart: con una calibrazione non salvata o
// in corso l'utente perde lavoro, e cosa fa lo scollegamento non è verificato.
$('btn-disconnect').addEventListener('click', () => {
  if (ops.busy && !confirm('A calibration is running. Disconnecting now interrupts it. Disconnect anyway?')) return;
  // Con una sessione lasciata aperta, scollegare NON è lo spegnimento che serve:
  // il blocco resta e il testo lo dice invece di lasciarlo intendere.
  if (!ops.busy && powerCycleApplies()) {
    if (!confirm('This controller was left in the middle of a calibration pass. Disconnecting doesn’t turn it off: '
      + 'it will still need a restart (Restart button, or hold PS for 10 s) before you can calibrate or save. '
      + (unsaved ? 'The calibration on it hasn’t been written to memory either. ' : '')
      + 'Disconnect anyway?')) return;
    return disconnect();
  }
  if (!ops.busy && unsaved && !confirm('This calibration hasn’t been written to memory, and disconnecting won’t save it. '
    + 'We haven’t confirmed whether disconnecting discards it. Disconnect anyway?')) return;
  return disconnect();
});
$('btn-serial').addEventListener('click', () => { serialShown = !serialShown; renderSerial(); });
$('calib-outcome').addEventListener('click', event => {
  const action = event.target?.closest?.('[data-outcome-action]')?.dataset.outcomeAction;
  if (action) runOutcomeAction(action);
});
$('btn-session-dismiss').addEventListener('click', () => {
  markTabUnsaved(false);
  $('banner-session').classList.add('hidden');
});
document.addEventListener('visibilitychange', syncBusyTitle);
$('btn-reboot').addEventListener('click', rebootController);
$('btn-retest').addEventListener('click', () => startDriftTest());

$('btn-quick').addEventListener('click', () => {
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
});
$('btn-quick-cancel').addEventListener('click', cancelQuickCalibration);
$('btn-quick-go').addEventListener('click', () => quickCalibrate());
$('btn-quick-alt').addEventListener('click', () => quickCalibrate({ anyway: true }));

$('btn-wizard').addEventListener('click', () => (calibrationAllowed() ? openWizard() : undefined));
$('btn-wizard-cancel').addEventListener('click', () => {
  if (wizard?.phase === 'corner' || wizard?.phase === 'ref') stopWizard();
  else if (wizard?.quickPending) {
    // "Run Quick instead": il wizard non ha mandato nulla (op già chiusa).
    closeModal('modal-wizard');
    $('btn-quick').click();
  } else closeModal('modal-wizard');
});
$('btn-wizard-next').addEventListener('click', wizardNext);
$('btn-wizard-escape').addEventListener('click', wizardEscape);

$('btn-range').addEventListener('click', () => (calibrationAllowed() ? openRange() : undefined));
$('btn-range-done').addEventListener('click', finishRange);
$('btn-range-start').addEventListener('click', startRange);
$('btn-range-cancel').addEventListener('click', cancelRangeIntro);

$('btn-flash').addEventListener('click', () => openFlashModal('block'));
// Dal promemoria: con Write spento porta al blocco che spiega perché, e
// altrimenti apre lo stesso modale di Write, con le stesse guardie.
$('btn-save-reminder').addEventListener('click', () => {
  if (currentWriteLock().mode === 'disabled') goToSaveStep();
  else openFlashModal('reminder');
});
$('banner-unsaved').addEventListener('animationend', event => {
  if (event.animationName === 'saveCue') $('banner-unsaved').classList.remove('save-step-cue');
});
// Seconda conferma per un risultato a rischio: Write si attiva solo spuntata.
$('flash-ack').addEventListener('change', () => {
  if (!$('flash-warning').classList.contains('hidden')) $('btn-flash-go').disabled = !$('flash-ack').checked;
});
$('btn-flash-cancel').addEventListener('click', () => {
  if (saveChapter) saveChapter.cancels += 1;
  closeModal('modal-flash');
});
$('btn-flash-go').addEventListener('click', doFlash);

// Test di precisione: il gioco legge solo gli stick (deps), nessun comando HID.
// I campioni arrivano per input report (stickSource), mai per frame; il
// seriale serve solo alla chiave locale salata di "Previous" (game.js).
const game = initGame({
  getSticks: () => sticks,
  subscribe: fn => stickSource.subscribe(() => fn(sticks, performance.now())),
  getSerial: () => deviceInfo?.serial ?? null,
  isAvailable: () => !!ds5 && !ops.busy,
  onReport: res => recordEvent('game', res),
  showModal: () => openModal('modal-game'),
  hideModal: () => closeModal('modal-game'),
});
function openGame(bypassGate = false) {
  if (!bypassGate && (!ds5 || ops.busy)) return;
  cancelDriftTest(); // libera la card drift dal suo loop prima di giocare
  game.open(bypassGate);
}
$('btn-game').addEventListener('click', () => openGame());

// Sensitivity Finder: usa esclusivamente lo stick destro e conserva il report
// nel browser. Non modifica la calibrazione e non richiede servizi esterni.
const sensitivityFinder = initSensitivityFinder({
  getSticks: () => sticks,
  isAvailable: () => !!ds5 && !ops.busy,
  getMeasuredRightDrift: () => lastDriftResult
    ? { ...lastDriftResult.right, unstable: lastDriftResult.unstable === true }
    : null,
  showModal: () => openModal('modal-sensitivity'),
  hideModal: () => closeModal('modal-sensitivity'),
});
function openSensitivityFinder(bypassGate = false) {
  if (!bypassGate && (!ds5 || ops.busy)) return;
  cancelDriftTest();
  sensitivityFinder.open(bypassGate);
}

const playtest = initPlaytest({
  getSticks: () => sticks,
  isAvailable: () => !!ds5 && !ops.busy,
  showModal: () => openModal('modal-playtest'),
  hideModal: () => closeModal('modal-playtest'),
  onReport: result => recordEvent('playtest', result),
});
function openPlaytest(bypassGate = false) {
  if (!bypassGate && (!ds5 || ops.busy)) return;
  cancelDriftTest();
  playtest.open(bypassGate);
}

function updateToolSwitch(mode) {
  for (const button of document.querySelectorAll('[data-tool]')) {
    const active = button.dataset.tool === mode;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

function switchControllerTool(mode, bypassGate = false) {
  if (mode !== 'calibration' && !EXPERIMENTAL_PREVIEW) return;
  if (!bypassGate && (!ds5 || ops.busy)) return;
  if (mode === 'calibration') {
    sensitivityFinder.close();
    playtest.close();
  } else if (mode === 'sensitivity') {
    playtest.close();
    openSensitivityFinder(bypassGate);
  } else if (mode === 'playtest') {
    sensitivityFinder.close();
    openPlaytest(bypassGate);
  } else return;
  updateToolSwitch(mode);
}

$('btn-sensitivity').addEventListener('click', () => switchControllerTool('sensitivity'));
$('btn-playtest').addEventListener('click', () => switchControllerTool('playtest'));
$('btn-sensitivity-exit').addEventListener('click', () => updateToolSwitch('calibration'));
$('btn-playtest-exit').addEventListener('click', () => switchControllerTool('calibration', true));
for (const button of document.querySelectorAll('[data-tool]')) {
  button.addEventListener('click', () => {
    switchControllerTool(button.dataset.tool, EXPERIMENTAL_PREVIEW);
  });
}

// avvisa prima di chiudere la pagina con modifiche non salvate
// Uscita dalla pagina con una calibrazione non salvata: chiude il periodo come
// 'left'. pagehide, non beforeunload (che può essere annullato dall'avviso qui
// sotto) né visibilitychange (una tab in background non è un'uscita).
window.addEventListener('pagehide', () => {
  // L'uscita può avvenire fra due click o con un comando in volo: la pagina
  // nuova deve trovare subito il blocco, anche se questa va nella BFCache.
  finalizeInterruptedWizard(wizard, { now: true });
  if (rangeOpening) reportAbandonedRange(rangeOpening, { now: true });
  if (rangeSession) reportAbandonedRange(rangeSession, { now: true });
  if (rangeClosing) reportAbandonedRange(rangeClosing, { now: true });
  closeSaveChapter('left', { now: true });
  emitLandings('left', { now: true });
});

// Avviso solo se c'è qualcosa da perdere che si potrebbe salvare: una
// calibrazione in corso, o una non salvata con Write libero. Con Write spento
// o protetto (esito da controllare) l'avviso spingerebbe a salvarla; i blocchi
// sopravvivono comunque al ricaricamento.
window.addEventListener('beforeunload', e => {
  if (ops.busy || (unsaved && currentWriteLock().mode === 'allowed')) { e.preventDefault(); e.returnValue = ''; }
});

/* ============================== consenso telemetria ============================== */

// Due checkbox sincronizzate (dialogo calibrazione rapida + footer):
// stesso stato in localStorage, cambiarne una aggiorna l'altra.
const consentBoxes = ['telemetry-consent', 'telemetry-consent-footer'].map($).filter(Boolean);
function setConsent(on) {
  if (!on) {
    consentEpoch += 1;
    for (const item of v2Outbox) if (item.state === 'queued') item.state = 'discarded';
    // I rilasci raccolti finora non partono più, nemmeno se la condivisione
    // torna accesa più tardi.
    calTimeline.clearLandings();
    landingDetector.reset();
  }
  storageWrite(TELEMETRY_CONSENT_KEY, on ? '1' : '0');
  for (const box of consentBoxes) box.checked = on;
}
for (const box of consentBoxes) {
  box.checked = telemetryEnabled();
  box.addEventListener('change', () => {
    // Togliere la spunta è "Don't share": con l'avviso a schermo lo risolve,
    // altrimenti spegne e scarta le code. Spuntarla riaccende; vale come
    // accettare la descrizione attuale (scope) solo nel footer, dove l'etichetta
    // nomina ogni categoria e porta alla descrizione completa. La casella del
    // modale Quick riaccende e basta: le categorie v2 aspettano l'avviso, che
    // ricompare al prossimo caricamento.
    if (!box.checked) {
      if (noticeOpen) { resolveNotice(false); return; }
      setConsent(false);
      pendingUploads = [];
      flushV2(false);
      return;
    }
    setConsent(true);
    if (box.id === 'telemetry-consent-footer' && !noticeOpen) {
      storageWrite(TELEMETRY_NOTICE_KEY, '1');
      storageWrite(TELEMETRY_SCOPE_KEY, String(TELEMETRY_SCOPE));
      flushV2(true);
    }
  });
}

// Spazio che l'avviso telemetria occupa in basso, in --notice-space: il CSS lo
// riserva come scroll-padding-bottom della pagina e come padding in fondo al
// body. Senza, su telefono il pannello dell'esito scorreva in vista con i suoi
// bottoni (Guided, recovery) sotto l'avviso, un foglio fisso di ~250 px.
function syncNoticeSpace() {
  const el = $('telemetry-notice');
  const root = document.documentElement;
  if (!el || !root?.style?.setProperty) return;
  let space = 0;
  if (!el.classList.contains('hidden') && typeof getComputedStyle === 'function')
    space = Math.ceil((el.offsetHeight || 0) + (parseFloat(getComputedStyle(el).bottom) || 0));
  root.style.setProperty('--notice-space', `${space}px`);
}

// Avviso una tantum al primo avvio. Banner persistente, non un toast che
// scompare: è una scelta da fare, e finché non è fatta niente lascia il browser.
function resolveNotice(keepSharing) {
  if (!noticeOpen) return;
  noticeOpen = false;
  storageWrite(TELEMETRY_NOTICE_KEY, '1');
  // Lo scope si scrive solo con "Keep sharing": "Don't share" non accetta la
  // descrizione. Se poi la persona rispunta la casella del modale Quick, le
  // categorie v2 aspettano l'avviso al prossimo caricamento; il footer, che le
  // nomina tutte, lo scrive da sé.
  if (keepSharing) storageWrite(TELEMETRY_SCOPE_KEY, String(TELEMETRY_SCOPE));
  setConsent(keepSharing);
  const queued = pendingUploads;
  pendingUploads = [];
  flushV2(keepSharing);
  if (keepSharing) {
    for (const entry of queued) uploadEvent(entry);
  } else {
    toast(noticeReturning
      ? 'Sharing is off. Nothing from this visit was sent, and nothing more will be. You can turn it back on in the footer.'
      : 'Nothing was sent. You can re-enable sharing anytime in the footer.', 5000);
  }
  const el = $('telemetry-notice');
  el.classList.add('closing');
  setTimeout(() => {
    el.classList.remove('closing');
    el.classList.add('hidden');
    syncNoticeSpace();
  }, reduceMotion.matches ? 0 : 180);
}

// Senza WebHID non esiste controller, quindi nessun evento può essere prodotto
// e non c'è niente da divulgare: mostrare l'avviso sarebbe solo attrito per chi
// apre il link dal telefono. Il flag resta non impostato, così la scelta viene
// chiesta davvero la prima volta che la pagina si apre su un browser che può
// usare il tool. L'opt-out nel footer resta comunque visibile e funzionante.
// Chi aveva già accettato una descrizione precedente (avviso letto, scope
// inferiore a quello corrente) rivede l'avviso prima dei nuovi campi per asse.
const noticeReturning = noticeSeen();
if (navigator.hid && telemetryEnabled() && !scopeAccepted()) {
  noticeOpen = true;
  $('notice-changed')?.classList.toggle('hidden', !noticeReturning);
  $('telemetry-notice').classList.remove('hidden');
  syncNoticeSpace();
  // L'altezza cambia con la larghezza (testo che va a capo, bottom sheet sotto
  // i 560 px): si rimisura a ogni cambio di dimensione dell'avviso.
  if (typeof ResizeObserver === 'function') new ResizeObserver(syncNoticeSpace).observe($('telemetry-notice'));
  else window.addEventListener('resize', syncNoticeSpace);
  $('btn-notice-ok').addEventListener('click', () => resolveNotice(true));
  $('btn-notice-optout').addEventListener('click', () => resolveNotice(false));
  // Il focus va all'avviso, non a una delle due scelte: lo screen reader lo
  // legge e nessuna risposta è preselezionata (né l'anello del focus fa
  // risaltare "Don't share", che è volutamente un link discreto).
  requestAnimationFrame(() => $('telemetry-notice').focus({ preventScroll: true }));
}

/* ============================== registrazione diagnostica ============================== */

// Per "poco dopo la calibrazione lo stick torna fuori centro": un registro di
// al più 30 minuti (js/diag/recorder.js) con connessioni, operazioni, Write, i
// rilasci di js/calib/landing.js e la posizione a riposo una volta al secondo.
// Parte solo dal pannello aperto dal footer, vive in memoria in questa scheda e
// non dipende dal consenso della telemetria, perché non manda nulla da solo:
// l'invio è un'azione a parte, con una sua conferma, e il consenso non cambia.
// Tempi relativi all'inizio, mai un orario; nessun seriale né chiave.
const diag = createDiagRecorder();
let diagStopTimer = null;
let diagRenderQueued = false;
let diagSentCode = null;
let diagSendReport = null; // il report mostrato nella conferma, quello che parte
let diagSending = false;
let diagSeq = 0;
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

function diagNote(type, data) {
  if (!diag.active) return;
  if (diag.note(performance.now(), type, data)) scheduleDiagRender();
}

// Gli eventi v2 di una calibrazione, di un Write o di un periodo non salvato:
// stessi builder della telemetria, costruiti anche con la condivisione spenta
// (dal report escono solo su conferma), con un sid fisso e un contatore
// proprio. Questo non li rende scollegabili: i valori (beforeAxes, afterAxes,
// passAxes, durate, board, fw) sono gli stessi degli eventi inviati, quindi
// con la condivisione accesa un report si può abbinare alla telemetria della
// stessa visita. Lo dicono docs/PRIVACY.md e il modale di invio.
function diagCalib(build, device) {
  if (!diag.active) return null;
  let event;
  try {
    event = build({
      sid: '00000000',
      seq: Math.min(255, diagSeq),
      board: device ? device.board : deviceInfo?.board ?? null,
      fw: device ? device.fw : deviceInfo?.fwversion ?? null,
    });
  } catch { return null; }
  diagSeq += 1;
  diagNote('calib', { event });
  return event;
}

// Dagli input report, come ogni altra misura: tempo del report HID.
function feedDiag() {
  const out = diag.push(sticks, lastStickReportAt ?? performance.now());
  if (out.stopped) diagStopped();
  else if (out.landings.length || out.row) scheduleDiagRender();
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

function closeDiagPanel() {
  // Chiudere il pannello non ferma la registrazione: il link del footer lo riapre.
  $('diag-panel').classList.add('hidden');
  $('btn-diag-open').setAttribute('aria-expanded', 'false');
  $('btn-diag-open').focus();
}

const diagOfferHolding = () => diagOffer?.state === 'shown';

function autoStartDiag() {
  if (diagAutoOff || diag.active) return;
  // Una registrazione fermata a mano e non inviata, o una che la proposta
  // trattiene, non si butta.
  if (diag.started && !diagSentCode && (!diagAuto || diagOfferHolding())) return;
  startDiag({ auto: true });
}

function startDiag({ auto = false } = {}) {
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
  diagSeq = 0;
  if (saveChapter) { saveChapter.diagRef = null; saveChapter.diagSessions = 0; }
  if (lastCalibV2) lastCalibV2.diagSeq = null;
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

function stopDiag() {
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
function noteDiagOutcome(view) {
  if ((view.kind === 'quick' || view.kind === 'guided') && view.center?.committed) {
    diagCentered = view.tone === 'ok' && Number.isFinite(view.center.worst)
      ? { controller: ds5, worst: view.center.worst } : null;
  }
  const reason = diagOfferReason(view);
  if (reason) offerDiag(reason);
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

function hideDiagOffer(action) {
  if (!diagOffer) return;
  if (diagOffer.state === 'shown') diagOffer.state = action;
  $('diag-offer').classList.add('hidden');
  recordEvent('diag-offer', { reason: diagOffer.reason, action });
}

function downloadDiag() {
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
function openDiagSend() {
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

async function sendDiag() {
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

$('btn-diag-open').addEventListener('click', () => {
  if ($('diag-panel').classList.contains('hidden')) openDiagPanel();
  else closeDiagPanel();
});
$('btn-diag-close').addEventListener('click', closeDiagPanel);
$('btn-diag-start').addEventListener('click', startDiag);
$('btn-diag-stop').addEventListener('click', stopDiag);
$('btn-diag-download').addEventListener('click', downloadDiag);
$('btn-diag-send').addEventListener('click', openDiagSend);
$('btn-diag-offer-send').addEventListener('click', openDiagSend);
$('btn-diag-offer-dismiss').addEventListener('click', () => hideDiagOffer('dismissed'));
$('btn-diag-send-go').addEventListener('click', () => sendDiag());
$('btn-diag-send-cancel').addEventListener('click', () => {
  if (diagSending) return;
  diagSendReport = null;
  closeModal('modal-diag-send');
});

/* ============================== tastiera ============================== */

// Esc chiude solo ciò che è annullabile senza lasciare il controller in uno
// stato inconsistente: mai durante una calibrazione (`busy`), e sul range solo
// nel passo introduttivo, prima di rangeBegin (una sessione aperta va chiusa
// con rangeEnd, non abbandonata: allora Cancel è nascosto ed Esc non fa nulla).
const ESC_DISMISS = {
  'modal-range': 'btn-range-cancel',
  'modal-quick': 'btn-quick-cancel',
  'modal-wizard': 'btn-wizard-cancel',
  'modal-flash': 'btn-flash-cancel',
  'modal-game': 'btn-game-exit',
  'modal-sensitivity': 'btn-sensitivity-exit',
  'modal-playtest': 'btn-playtest-exit',
  'modal-diag-send': 'btn-diag-send-cancel',
};

document.addEventListener('keydown', e => {
  const activeModal = activeModalEl();
  if (e.key === 'Tab' && activeModal) {
    // Trappola completa: con zero elementi, o con il fuoco sul pannello o
    // fuori dal modale, Tab non esce mai verso header, avviso o BODY.
    const focusable = visibleFocusables(activeModal);
    const active = document.activeElement;
    const index = focusable.indexOf(active);
    if (!focusable.length) { e.preventDefault(); focusPanel(activeModal); return; }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (index === -1) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
    else if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    return;
  }
  if (e.key !== 'Escape' || ops.busy) return;
  for (const [modalId, btnId] of Object.entries(ESC_DISMISS)) {
    const modal = $(modalId);
    if (modal.classList.contains('hidden')) continue;
    const btn = $(btnId);
    // Esc chiude e basta: sulla proposta di Quick il cancel del wizard la avvierebbe.
    if (modalId === 'modal-wizard' && wizard?.quickPending) { closeModal(modalId); return; }
    // il cancel del wizard sparisce a procedura avviata: allora Esc non fa nulla
    if (btn && !btn.disabled && !btn.classList.contains('hidden')) btn.click();
    return;
  }
});

/* ============================== boot ============================== */

async function boot() {
  // Una calibrazione di un caricamento precedente di questa scheda, mai
  // scritta né scartata di sicuro: può essere ancora attiva sul controller.
  if (tabUnsavedFlag()) $('banner-session').classList.remove('hidden');
  if (!navigator.hid) {
    showUnsupported();
    if (location.protocol === 'file:') {
      showHeroError('<b>Opened from file://.</b> WebHID needs a secure context: serve the folder over HTTP (e.g. <code>python3 -m http.server</code>).');
    }
    return;
  }
  setConnecting(false);

  navigator.hid.addEventListener('disconnect', e => {
    if (adopting && e.device === adopting.device) adopting.aborted = true;
    if (ds5 && e.device === ds5.device) {
      // Disconnessione subito dopo un Restart inviato: il riavvio è avvenuto e
      // ha chiuso la sessione lasciata aperta.
      if (rebootConfirmedBy(ds5) && powerCycleApplies())
        clearPowerCycle('Restart confirmed by the disconnect: the restart should have closed the calibration pass left open (a session still open would be refused, never committed).', ds5, deviceKey, 'restart');
      log('Controller disconnected.');
      teardown('Controller disconnected.');
    }
  });

  // Un controller già autorizzato che torna (riavvio, cavo ricollegato) si
  // riaggancia da solo, senza passare dal selettore del browser.
  navigator.hid.addEventListener('connect', e => {
    if (ds5 || adopting || !isDualSense(e.device)) return;
    log('DualSense reconnected: connecting automatically…');
    adopt(e.device).catch(autoConnectFailed);
  });

  // riconnessione automatica se il permesso è già stato concesso; tra più
  // DualSense autorizzati si preferisce quello via USB
  try {
    const devices = (await navigator.hid.getDevices()).filter(isDualSense);
    const known = devices.find(isUsbDevice) ?? devices[0];
    if (known) {
      log('DualSense already authorized: connecting automatically…');
      await adopt(known);
    }
  } catch (error) {
    autoConnectFailed(error);
  }
}

// Un'apertura fallita (controller tenuto da Steam o da un'altra tab) prima
// finiva solo nel log: la hero restava muta.
function autoConnectFailed(error) {
  log(`Auto-connection failed: ${error.name ? `${error.name}: ` : ''}${error.message || error}`);
  if (ds5) return;
  showConnectError(error);
}

boot();

// Hook di sviluppo: simula la posizione degli stick senza controller.
window.__senseSimulate = (lx, ly, rx, ry) => { sticks = { lx, ly, rx, ry }; notifyStickSample(); };
window.__senseExtractStable = extractStableSamples;
window.__senseWaitForStable = waitForStable;
// Storico locale delle calibrazioni (telemetria per futura calibrazione ML).
window.__senseCalibSessions = () => JSON.parse(storageRead(CALIB_STORE_KEY, '[]'));
// Il report diagnostico com'è ora (lo stesso che Download JSON salverebbe).
window.__senseDiagnostics = () => (diag.started ? diag.report(performance.now()) : null);
// Eventi v2 di questa pagina con il loro stato (queued, sending, sent, failed,
// discarded). Solo memoria: ricaricare la pagina li perde.
window.__senseTelemetryV2 = () => v2Outbox.map(item => ({ state: item.state, event: JSON.parse(JSON.stringify(item.event)) }));
window.__senseDials = { dialL, dialR, dialWizL, dialWizR, dialRangeL, dialRangeR };
// Apre il gioco bypassando il gate isAvailable: utile per testare senza controller
// in coppia con __senseSimulate.
window.__senseGameOpen = () => openGame(true);
if (EXPERIMENTAL_PREVIEW) {
  // Preview condivisibile senza HID per controllare gli esperimenti in sviluppo.
  // __senseSimulate alimenta gli stick senza un controller collegato.
  window.__senseSensitivityOpen = () => openSensitivityFinder(true);
  window.__sensePlaytestOpen = () => switchControllerTool('playtest', true);
  if (location.hash === '#sensitivity-demo') openSensitivityFinder(true);
  if (location.hash === '#playtest-demo') switchControllerTool('playtest', true);
}
