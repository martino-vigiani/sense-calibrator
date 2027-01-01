// Gli eventi v2 di una calibrazione e ciò che la segue: il periodo "non
// salvato" in cui ricade (`saveChapter`) e la cronologia della visita
// (`calTimeline`). Un evento di un ciclo orfano non entra mai nel periodo di
// un altro controller.

import { createCalTimeline } from '../telemetry-timeline.js';
import { buildSaveEvent } from '../telemetry-v2.js';
import { diagCalib } from './diag-log.js';
import { ds5, ops } from './session.js';
import { emitV2 } from './telemetry.js';
import { labelTrace } from './traces.js';
import { currentWriteLock } from './write-lock.js';

// La cronologia della visita: tempo dall'ultima calibrazione e rilasci da allora.
export const calTimeline = createCalTimeline();

let lastCalibV2 = null; // { seq, diagSeq, committed, claimed, at, owner, epoch }
// Una calibrazione registrata poco prima che `unsaved` si alzi (lo stallo, il
// range completo) apre lei il periodo. Oltre questa finestra l'evento è di
// un'altra storia, per esempio l'esito 'disconnected' di un ciclo orfano
// arrivato dopo il teardown, e il periodo nuovo non lo eredita.
const CALIB_SEED_MS = 5000;

// Evento di una calibrazione (quick, guided, range): lo lega al periodo "non
// salvato" in corso, o a quello che si apre subito dopo (lo stallo registra la
// sessione prima di alzare `unsaved`).
// Due numerazioni: `seq` è quella della telemetria (null con la condivisione
// spenta), `diagSeq` quella del report diagnostico in corso (null senza
// registrazione). Il periodo le tiene separate, così il `save` di ciascuno
// rimanda a un evento che sta nello stesso flusso.
// `options.trace`: la traccia grezza della corsa, che porta lo stesso evento.
export function emitCalibV2(build, options) {
  const diagEvent = diagCalib(build, options?.device ?? null);
  const event = emitV2(build, { ...options, diag: false });
  labelTrace(options?.trace, event, build);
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

// Una registrazione diagnostica nuova: i numeri di quella vecchia non valgono.
export function forgetDiagRefs() {
  if (saveChapter) { saveChapter.diagRef = null; saveChapter.diagSessions = 0; }
  if (lastCalibV2) lastCalibV2.diagSeq = null;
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

// Si apre quando `unsaved` passa a vero e si chiude con un Write riuscito
// ('saved'), uno scollegamento ('disconnected', il teardown abbassa `unsaved`)
// o l'uscita dalla pagina ('left', via pagehide: best effort, un evento che
// non arriva il report lo conta come esito ignoto). Conta cosa è successo nel
// mezzo: aperture del modale di Write (dal blocco o dal promemoria), Cancel,
// tentativi e l'ultimo esito, e se il blocco è mai stato in vista.
export let saveChapter = null;
export let savedThisLoad = false;

export function openSaveChapter({ seen }) {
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
    seen,
  };
  if (seed) claimCalib(saveChapter, seed);
}

export function saveStepSeen() {
  if (saveChapter) saveChapter.seen = true;
}
export function countInSaveChapter(field) {
  if (saveChapter) saveChapter[field] += 1;
}

export function closeSaveChapter(result, { now = false } = {}) {
  if (result === 'saved') savedThisLoad = true;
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
