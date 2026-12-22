// Ciò che la pagina osserva mentre nessuno calibra, dagli stessi input report:
// rumore a riposo, rilasci e contatti instabili. Nessun comando HID.

import { createContactFaultDetector } from '../calib/contact-fault.js';
import { createLandingDetector } from '../calib/landing.js';
import { createRestNoiseCollector } from '../calib/rest-noise.js';
import { buildLandingEvent, buildRestEvent } from '../telemetry-v2.js';
import { contactFaultView } from '../ui/contact-fault-view.js';
import { calTimeline, savedThisLoad } from './calib-events.js';
import { $, setLive } from './dom.js';
import { driftTest } from './drift-test.js';
import { flashing } from './flash.js';
import { wizard } from './guided-flow.js';
import { activeModalEl } from './modals.js';
import { powerCycleApplies } from './power-cycle.js';
import { rangeBusy } from './range-flow.js';
import { tabUnsavedFlag, unsaved } from './save-step.js';
import { ds5, ops } from './session.js';
import { lastStickReportAt, sticks } from './sticks.js';
import { emitV2, recordEvent, telemetryEnabled } from './telemetry.js';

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
  if (!ds5 || document.hidden || ops.busy || flashing || rangeBusy() || powerCycleApplies()) return false;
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

export function feedRestNoise(now) {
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

const landingDetector = createLandingDetector();
let landingSlowCheckAt = -Infinity;
let landingSlowBlocked = false;
function landingAllowed(now) {
  if (!ds5 || ops.busy || flashing || wizard || rangeBusy() || powerCycleApplies()) return false;
  if (now - landingSlowCheckAt > 200 || now < landingSlowCheckAt) {
    landingSlowCheckAt = now;
    landingSlowBlocked = !telemetryEnabled();
  }
  return !landingSlowBlocked;
}

export function feedLandings(now) {
  if (!landingAllowed(now)) {
    landingDetector.reset();
    return;
  }
  for (const landing of landingDetector.push(sticks, lastStickReportAt ?? now)) {
    if (calTimeline.landing(landing, landing.t)) emitLandings('count');
  }
}

export function emitLandings(trigger, { now = false } = {}) {
  const pending = calTimeline.pending(trigger, performance.now());
  if (!pending) return;
  // Non nel report diagnostico: lì i rilasci ci sono già, uno per uno.
  if (emitV2(ctx => buildLandingEvent(ctx, pending), { now, diag: false })) calTimeline.sent(trigger);
}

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
  return !!ds5 && !ops.busy && !flashing && !wizard && !rangeBusy();
}

export function feedContactFault(now) {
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

// Teardown: le finestre in corso e le prove del contatto sono del controller.
export function forgetObservations() {
  restNoise.reset();
  landingDetector.reset();
  contactFault.clear();
  renderContactFault();
}

// Condivisione spenta: i rilasci raccolti finora non partono più, nemmeno se
// torna accesa più tardi.
export function discardLandings() {
  calTimeline.clearLandings();
  landingDetector.reset();
}
