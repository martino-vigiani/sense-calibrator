// Tutto ciò che la pagina registra: lo storico locale, l'evento v1 e gli
// eventi v2, con il consenso davanti a ogni invio. Possiede il consenso
// (preferenze salvate, epoca di revoca, avviso a schermo) e le due code; i
// bottoni che lo cambiano stanno in consent.js.

import { TELEMETRY_SCOPE, uploadEventV2, validateEventV2 } from '../telemetry-v2.js';
import { uploadCalibrationEvent } from '../telemetry.js';
import { diagCalib } from './diag-log.js';
import { log } from './dom.js';
import { CALIB_STORE_KEY, storageProbe, storageRead, storageRemove, storageWrite } from './local-store.js';
import { deviceInfo } from './session.js';

// localStorage sempre. L'upload è attivo di default e comprende le registrazioni
// del controller (js/app/traces.js). Mai seriale o ID; niente parte prima della
// risposta all'avviso. '0' esplicito = opt-out persistito.
export const TELEMETRY_CONSENT_KEY = 'sense-telemetry-consent';
const TELEMETRY_NOTICE_KEY = 'sense-telemetry-notice';

// Un "no" che localStorage ha rifiutato di scrivere: vale per questa pagina.
let refusedHere = false;

// Un consenso che non si riesce a leggere vale come spento.
export const telemetryEnabled = () => {
  if (refusedHere) return false;
  const value = storageProbe(TELEMETRY_CONSENT_KEY);
  return value !== undefined && value !== '0';
};
export const noticeSeen = () => storageRead(TELEMETRY_NOTICE_KEY) === '1';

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
export function recordEvent(kind, data = {}) {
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
export function recordSessionOnce(session) {
  if (recordedSessions.has(session)) return;
  recordedSessions.add(session);
  recordCalibSession(session);
}

// Fuoco-e-dimentica, mai bloccante: un endpoint giù non deve mai far fallire
// una calibrazione. Un 4xx/5xx non viene più registrato come invio riuscito.
function uploadEvent(entry) {
  if (!telemetryEnabled() || noticeOpen) return;
  uploadCalibrationEvent(entry)
    .then(sent => { if (sent) log('Calibration result sent.'); })
    .catch(error => log(`Calibration result not sent: ${error.message}`));
}

// Stesso consenso di v1, più un livello: `sense-telemetry-scope` è la versione
// della descrizione che la persona ha visto e accettato ("Keep sharing" o una
// casella di condivisione spuntata a mano). Gli eventi v2 partono solo con
// scope ≥ TELEMETRY_SCOPE; prima restano in coda (limitata) mentre l'avviso è
// a schermo, e "Don't share" li scarta. Chi aveva accettato solo v1 rivede
// l'avviso una volta, con il testo nuovo: le categorie nuove (esiti di tutte
// le calibrazioni, salvataggio, rumore a riposo) non sono quelle a cui aveva
// detto sì.
export const TELEMETRY_SCOPE_KEY = 'sense-telemetry-scope';
export const scopeAccepted = () => Number(storageRead(TELEMETRY_SCOPE_KEY)) >= TELEMETRY_SCOPE;
export let noticeOpen = false;
// Il sid v2 (8 cifre esadecimali, contratto) è suo, non SESSION_ID: quello
// finisce nello storico locale (`sense-calib-sessions`), e un codice scritto su
// disco collegherebbe gli eventi inviati a chi ha accesso al browser. Questo
// vive solo in memoria, per un caricamento di pagina. Lo portano anche le
// tracce (traces.js).
export const VISIT_SID = [...crypto.getRandomValues(new Uint8Array(4))].map(b => b.toString(16).padStart(2, '0')).join('');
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
export const sentEvents = () => v2Outbox.map(item => ({ state: item.state, event: JSON.parse(JSON.stringify(item.event)) }));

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
      .catch(error => { item.state = 'failed'; log(`Calibration event not sent: ${error.message}`); });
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
export function emitV2(build, { device = null, now = false, diag = true, diagBuild = build } = {}) {
  if (diag) diagCalib(diagBuild, device);
  if (!telemetryEnabled() || v2Seq >= V2_MAX_PER_LOAD || v2Seq > 255) return null;
  const ctx = {
    sid: VISIT_SID,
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

// Le due code, quando la scelta arriva: partono (v2 in ordine) o si scartano.
export function releaseQueues(keepSharing) {
  const queued = pendingUploads;
  pendingUploads = [];
  flushV2(keepSharing);
  if (keepSharing) for (const entry of queued) uploadEvent(entry);
}

// Revoca: niente di ciò che è già in fila parte più.
export function revokeQueued() {
  consentEpoch += 1;
  for (const item of v2Outbox) if (item.state === 'queued') item.state = 'discarded';
}
// Un "no" non scritto toglie almeno lo scope accettato (togliere non chiede
// spazio): al prossimo caricamento ricompare l'avviso, e niente parte prima.
export function saveConsent(on) {
  const saved = storageWrite(TELEMETRY_CONSENT_KEY, on ? '1' : '0');
  refusedHere = !on && !saved;
  if (refusedHere) storageRemove(TELEMETRY_SCOPE_KEY);
}
export const saveNoticeSeen = () => storageWrite(TELEMETRY_NOTICE_KEY, '1');
export const saveScopeAccepted = () => storageWrite(TELEMETRY_SCOPE_KEY, String(TELEMETRY_SCOPE));
export function setNoticeOpen(open) { noticeOpen = open; }

export function flushV2(keepSharing) {
  const queued = v2Pending;
  v2Pending = [];
  for (const item of queued) {
    if (keepSharing) sendV2(item);
    else item.state = 'discarded';
  }
}
