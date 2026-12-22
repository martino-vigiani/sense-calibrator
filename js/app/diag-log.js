// La registrazione diagnostica in corso (js/diag/recorder.js) e i due modi di
// scriverci dentro. Sta in basso perché ci scrivono tutti; il pannello, l'avvio
// e l'invio stanno in diag-panel.js, che ascolta `diagChanged`.

import { createDiagRecorder } from '../diag/recorder.js';
import { deviceInfo } from './session.js';
import { createSignal } from './signal.js';

// Per "poco dopo la calibrazione lo stick torna fuori centro": un registro di
// al più 30 minuti (js/diag/recorder.js) con connessioni, operazioni, Write, i
// rilasci di js/calib/landing.js e la posizione a riposo una volta al secondo.
// Parte solo dal pannello aperto dal footer, vive in memoria in questa scheda e
// non dipende dal consenso della telemetria, perché non manda nulla da solo:
// l'invio è un'azione a parte, con una sua conferma, e il consenso non cambia.
// Tempi relativi all'inizio, mai un orario; nessun seriale né chiave.
export const diag = createDiagRecorder();

let diagSeq = 0;
export function restartDiagSeq() { diagSeq = 0; }

// Qualcosa di nuovo da disegnare.
export const diagChanged = createSignal();

export function diagNote(type, data) {
  if (!diag.active) return;
  if (diag.note(performance.now(), type, data)) diagChanged.emit();
}

// Gli eventi v2 di una calibrazione, di un Write o di un periodo non salvato:
// stessi builder della telemetria, costruiti anche con la condivisione spenta
// (dal report escono solo su conferma), con un sid fisso e un contatore
// proprio. Questo non li rende scollegabili: i valori (beforeAxes, afterAxes,
// passAxes, durate, board, fw) sono gli stessi degli eventi inviati, quindi
// con la condivisione accesa un report si può abbinare alla telemetria della
// stessa visita. Lo dicono docs/PRIVACY.md e il modale di invio.
export function diagCalib(build, device) {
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
