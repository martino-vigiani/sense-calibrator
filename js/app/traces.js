// Le tracce grezze (docs/raw-traces.md): il registratore di js/trace/ legato
// alla pagina. I flussi chiamano qui; qui nessuno chiama un flusso né manda un
// comando. Ogni ingresso è protetto: se il registratore lancia si spegne fino
// al prossimo caricamento, e la calibrazione non se ne accorge.

import { board, firmware, TELEMETRY_APP_BUILD, TELEMETRY_SCOPE, validateEventV2 } from '../telemetry-v2.js';
import { encodePart, planTrace } from '../trace/encode.js';
import { MARK } from '../trace/marks.js';
import { createTraceRecorder, RECORDER_DEFAULTS } from '../trace/recorder.js';
import { createTraceQueue, postTracePart } from '../trace/upload.js';
import { LOCAL_PREVIEW_HOSTS, log } from './dom.js';
import { deviceInfo, ds5, ops } from './session.js';
import { pageClock } from './sticks.js';
import { noticeOpen, scopeAccepted, telemetryEnabled, VISIT_SID } from './telemetry.js';

// L'unico punto che decide se una traccia si può registrare e spedire:
//   'on'       condivisione accesa e descrizione attuale accettata
//   'waiting'  avviso a schermo: si registra in memoria, non parte nulla
//   'off'      niente anello, niente tracce
// Una scelta sola per tutto (decisione D1 in docs/raw-traces.md).
function traceConsent() {
  if (!telemetryEnabled()) return 'off';
  if (noticeOpen) return 'waiting';
  return scopeAccepted() ? 'on' : 'off';
}

// Solo su localhost (keepTracesHere): registra senza spedire, per le prove su
// un controller vero e per il banco di misure con la risposta nota.
let keepLocal = false;
const KEEP_MAX = 20;
let keptTraces = [];

// Uno stacco durante Quick lascia un ciclo orfano che se ne accorge anche dopo
// una decina di secondi: con 5 s la traccia partiva senza esito.
const LABEL_WAIT_MS = 30_000;
let traceOff = false; // un errore del registratore, o il servizio ha chiuso
const unlabelled = new Map(); // traccia chiusa senza esito → timer

const recorder = createTraceRecorder({ onClosed: traceClosed });
const traceContext = () => ({ scope: TELEMETRY_SCOPE, sid: VISIT_SID, app: TELEMETRY_APP_BUILD, skipped: recorder.skipped });
const traceQueue = createTraceQueue({
  consent: traceConsent,
  busy: () => ops.busy,
  context: traceContext,
  send: postTracePart,
  clock: { now: () => performance.now(), setTimeout: pageClock.setTimeout, clearTimeout: pageClock.clearTimeout },
  CompressionStream: typeof CompressionStream === 'function' ? CompressionStream : null,
  AbortController: typeof AbortController === 'function' ? AbortController : null,
  release: releaseTrace,
  skip: () => { guarded(() => recorder.noteSkipped()); },
  onRevoked: () => { guarded(syncRecorder); },
  onStop: () => { traceOff = true; syncRecorder(); },
});

function recorderFailed(error) {
  traceOff = true;
  try { log(`Trace recorder off: ${error?.message ?? error}`); } catch { /* il registro non conta */ }
  try { recorder.setOn(false); } catch { /* già spento per la pagina: traceOff */ }
}
function guarded(fn) {
  if (traceOff) return null;
  try { return fn() ?? null; } catch (error) { recorderFailed(error); return null; }
}

function releaseTrace(trace) {
  try { recorder.release(trace); } catch { /* resta solo memoria occupata */ }
}

function syncRecorder() {
  recorder.setOn(!traceOff && ds5 !== null && (keepLocal || traceConsent() !== 'off'));
}

/* --------- ciò che arriva dal controller --------- */

// Percorso caldo (~250 Hz): niente letture del consenso né chiusure qui.
export function feedTrace(event, handledAt) {
  if (traceOff) return;
  try { recorder.report(event.reportId, event.data, event.timeStamp, handledAt); } catch (error) { recorderFailed(error); }
}

export function traceConnected() { guarded(syncRecorder); }
export function traceDisconnected() {
  guarded(() => {
    recorder.disconnect(performance.now());
    syncRecorder();
  });
}
export function traceVisibility() { guarded(() => recorder.setHidden(document.hidden === true, performance.now())); }

/* --------- marcatori --------- */

// Un marcatore di `controller`: quello di un ciclo orfano non finisce mai nella
// traccia del controller arrivato dopo.
export function markTrace(controller, code, a = 0, b = 0, v = 0) {
  guarded(() => {
    const owner = recorder.current ? recorder.current.owner : ds5;
    if (owner === controller) recorder.mark(code, a, b, v, performance.now());
  });
}
// Un marcatore di una corsa: vale solo finché la sua traccia è quella aperta.
export function markRun(trace, code, a = 0, b = 0, v = 0) {
  if (trace) guarded(() => { if (trace === recorder.current) recorder.mark(code, a, b, v, performance.now()); });
}
// L'osservatore di DS5 (js/ds5.js): passo del comando, numero, valore.
const HID_MARKS = { send: MARK.HID_SEND, sent: MARK.HID_SENT, reply: MARK.HID_REPLY, fail: MARK.HID_FAIL };
export function traceCommand(controller, step, command, value) {
  markTrace(controller, HID_MARKS[step], command, 0, value);
}

/* --------- una corsa --------- */

// Subito dopo ops.beginOp(). null se non si registra; le funzioni qui sotto lo
// accettano.
export function beginTrace(kind, controller, start = null) {
  return guarded(() => {
    syncRecorder();
    if (traceQueue.full) { recorder.noteSkipped(); return null; }
    return recorder.begin({
      kind, start, owner: controller, board: board(deviceInfo?.board), fw: firmware(deviceInfo?.fwversion),
    }, performance.now());
  });
}

// L'evento v2 della corsa, o null se la telemetria non l'ha costruito. Con le
// tracce tenute qui (keepTracesHere) lo si costruisce comunque: il file serve
// proprio a confrontare esito e letture.
export function labelTrace(trace, event, build) {
  if (!trace) return;
  guarded(() => {
    trace.event = event;
    if (!event && keepLocal) {
      const own = build({ sid: VISIT_SID, seq: 0, board: trace.board, fw: trace.fw });
      if (validateEventV2(own) === null) trace.event = own;
    }
    settleLabel(trace);
  });
}

// La corsa ha il suo esito: comincia la coda. Idempotente, così un `finally`
// può chiudere ciò che è sfuggito.
export function endTrace(trace, { notStarted = null, preflight = null, lap = false } = {}) {
  if (!trace) return;
  guarded(() => {
    if (notStarted) { trace.notStarted = notStarted; settleLabel(trace); }
    if (preflight) trace.preflight = preflightLabel(preflight);
    if (trace !== recorder.current || trace.state !== 'run') return;
    recorder.endRun(trace, performance.now(), { lap });
    watchTail(trace);
  });
}
export function endTraceLap(trace) {
  if (trace) guarded(() => { if (trace === recorder.current) recorder.endLap(performance.now()); });
}

// Solo ciò che runQuick ha già detto, senza testo.
function preflightLabel({ stage = null, reason = null, side = null, offset = null }) {
  return {
    stage, reason, side,
    offset: Number.isFinite(offset) ? Math.min(200, Math.max(0, Math.round(offset * 100) / 100)) : null,
  };
}

// Chiude una coda che non riceve report. Non misura nulla.
function watchTail(trace) {
  pageClock.setTimeout(() => {
    guarded(() => { if (recorder.tailAlive(trace, performance.now())) watchTail(trace); });
  }, RECORDER_DEFAULTS.silentMs);
}

/* --------- una traccia chiusa --------- */

function settleLabel(trace) {
  trace.labelled = true;
  if (!unlabelled.has(trace)) return;
  pageClock.clearTimeout(unlabelled.get(trace));
  unlabelled.delete(trace);
  handOver(trace);
}

// Senza esito (un ciclo orfano che deve ancora accorgersi dello stacco) si
// aspetta un poco, poi parte senza.
function traceClosed(trace) {
  if (trace.labelled) { handOver(trace); return; }
  unlabelled.set(trace, pageClock.setTimeout(() => {
    unlabelled.delete(trace);
    guarded(() => handOver(trace));
  }, LABEL_WAIT_MS));
}

function handOver(trace) {
  if (!keepLocal) { traceQueue.add(trace); return; }
  keptTraces.push(trace);
  while (keptTraces.length > KEEP_MAX) releaseTrace(keptTraces.shift());
}

// Una revoca: anello, traccia aperta e tutto ciò che aspetta spariscono, e una
// richiesta in volo si interrompe. Vale anche se intanto il consenso è tornato.
export function revokeTraces() {
  if (keepLocal) return;
  for (const [trace, timer] of unlabelled) { pageClock.clearTimeout(timer); releaseTrace(trace); }
  unlabelled.clear();
  traceQueue.discard();
  guarded(() => recorder.setOn(false));
}
// Dopo ogni cambio di consenso.
export function traceConsentChanged() {
  if (traceConsent() === 'off') revokeTraces();
  guarded(syncRecorder);
  traceQueue.kick();
}

// Stato delle tracce di questa pagina, per il debug: numeri, mai contenuti.
export const traceStates = () => traceQueue.states();

/* --------- solo su localhost --------- */

// Da qui alla chiusura della pagina le tracce restano in memoria e nessuna
// parte. saveTracesHere le scarica in un file con il formato di un giorno del
// servizio: u32 con la lunghezza, poi la parte, e così via.
function keepTracesHere() {
  traceQueue.discard();
  keepLocal = true;
  guarded(syncRecorder);
  return recorder.on;
}
async function encodeKept() {
  const records = [];
  for (const trace of keptTraces) {
    const plan = planTrace(trace);
    for (let part = 0; part < plan.parts; part++) {
      const body = await encodePart(trace, plan, part, traceContext(), {
        CompressionStream: typeof CompressionStream === 'function' ? CompressionStream : null,
      });
      const length = new Uint8Array(4);
      new DataView(length.buffer).setUint32(0, body.length, true);
      records.push(length, body);
    }
  }
  return records;
}
async function saveTracesHere() {
  const records = await encodeKept();
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(records, { type: 'application/octet-stream' }));
  link.download = 'sense-traces.sctp';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  return keptTraces.length;
}
if (LOCAL_PREVIEW_HOSTS.has(location.hostname)) {
  window.__senseTraceKeep = keepTracesHere;
  window.__senseTraceSave = saveTracesHere;
}
