// Al collegamento: cosa la scheda ricorda di questo controller (un esito da
// controllare, un range incompleto, una sessione lasciata aperta, una
// calibrazione mai salvata) e come lo dice.

import { powerCycleReminderView, unsavedLostView } from '../ui/outcome.js';
import { calTimeline } from './calib-events.js';
import { $, log, toast } from './dom.js';
import { clearOutcome, showOutcome } from './outcome-panel.js';
import { clearPowerCycle, powerCycle, powerCycleApplies, writeLockChanged } from './power-cycle.js';
import { deviceKey, ds5, ops } from './session.js';
import {
  adoptCenter, centerLockFor, rangeLockFor, rangeLockMessage, rangeLocks, syncRangeLockTitle,
} from './write-lock.js';

export function reapplyCenterWriteLock() {
  const lock = centerLockFor(deviceKey);
  if (!lock) return;
  if (lock.center && lock.view) {
    adoptCenter(lock.view);
    showOutcome({ ...lock.view, kind: 'previous-result', center: null,
      title: `Previous result: ${lock.view.title}`,
      lines: ['Run the drift test: this result is from before the controller disconnected.', ...lock.view.lines] });
  } else {
    showOutcome({ kind: 'reminder', tone: 'warn', title: 'Previous result needs checking',
      lines: [lock.mode === 'guarded'
        ? 'Run the drift test before saving: the last result needs checking.'
        : 'Write is off until you calibrate again.'],
      sticks: [], actions: [], repair: false });
  }
}

// Al collegamento: un blocco lasciato da un altro controller (entrambi i
// seriali noti e diversi) non vale per questo, ma resta sospeso per il suo;
// altrimenti vale e l'utente viene avvisato che il range incompleto può essere
// ancora attivo.
export function reapplyRangeWriteLock(key) {
  if (!rangeLocks.locks.size) return;
  syncRangeLockTitle();
  writeLockChanged.emit();
  const reason = rangeLockFor(key);
  if (!reason) {
    log('A different controller is connected: the range write lock of the previous one does not apply to it (it still applies to that controller).');
    return;
  }
  const msg = rangeLockMessage(reason);
  log(msg);
  toast(msg, 9000);
}

// Calibrazione salvabile (Write libero) mai scritta quando il controller si è
// staccato: { key } del controller, chiave salata della pagina (null se il
// seriale non era leggibile). Al ricollegamento dello stesso controller, se
// nessun blocco ha già occupato il pannello, lo dice una volta. Solo in
// memoria: dopo un ricaricamento c'è già #banner-session.
let lostSave = null;
export function noteLostSave(key) { lostSave = { key }; }
export function reapplyLostSave(key) {
  if (!lostSave || lostSave.key !== key) return;
  lostSave = null;
  if (!$('calib-outcome').classList.contains('hidden')) return;
  log('The last calibration on this controller was never written to memory before it disconnected.');
  showOutcome(unsavedLostView());
}

// Al collegamento: se un blocco vale per il controller appena adottato, il
// pannello lo dice subito, con Restart e la conferma di spegnimento.
export function reapplyPowerCycle() {
  if (!powerCycle.locks.size) return;
  const lock = ds5 ? powerCycle.lockFor(ds5, deviceKey) : null;
  if (!lock) {
    log('A different controller is connected: the open calibration session of the previous one does not apply to it (it still applies to that controller).');
    writeLockChanged.emit();
    return;
  }
  log('This controller may still have a calibration pass left open: restart it before calibrating or saving.');
  showOutcome(powerCycleReminderView({ reload: lock.reload }));
}

// Conferma esplicita di uno spegnimento fatto a mano. Il calibBegin successivo
// resta senza riparazione (repairAllowed): se il controller non era stato
// spento davvero, l'avvio viene rifiutato e il blocco torna, senza commit.
export function confirmPoweredOff() {
  if (!powerCycleApplies() || ops.busy) return;
  const ok = confirm('Since that calibration, did you turn the controller off (PS held for 10 s until the light went out, or Restart)? Unplugging isn’t enough.');
  if (!ok) return;
  calTimeline.op('power-cycle');
  clearPowerCycle('Power-off confirmed by the user: calibration unblocked. A session still open would be refused, never committed.', ds5, deviceKey, 'confirm');
  // Un controller dal seriale illeggibile non toglie i blocchi con chiave
  // (vedi clearPowerCycle): se uno vale ancora, il promemoria resta.
  if (powerCycleApplies()) reapplyPowerCycle();
  else clearOutcome();
}
