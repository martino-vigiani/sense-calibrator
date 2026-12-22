// Si può scrivere in memoria? Qui stanno gli ingredienti della risposta: cosa
// monta ora la RAM del controller (ultimo esito del centro e del range, sono
// indipendenti: un Quick riuscito non ripara un range incompleto e viceversa)
// e i blocchi che seguono un controller anche dopo che si è staccato. La
// regola è writeLockFor (js/ui/outcome.js); chi disegna è save-step.js.

import { createCenterLocks, createRangeLocks } from '../calib/controller-locks.js';
import { writeLockFor } from '../ui/outcome.js';
import { $, toast } from './dom.js';
import { lastNvStatus } from './nv.js';
import { powerCycleApplies, writeLockChanged } from './power-cycle.js';
import { deviceKey, ds5 } from './session.js';
import { createTabFlag } from './tab-flag.js';

export let centerState = null;
let rangeState = null;
// La vista da cui viene centerState: le cifre per il passo di salvataggio.
export let lastCenterView = null;

// Ricontrollo del centro dopo un range completo (H12, non verificato su
// hardware; telemetria v2: centro fuori 12 volte su 13 dopo un range
// completo). Lo risolve il primo test drift stabile sullo stesso controller
// senza commit in mezzo; nessun comando HID, solo la misura che il test fa già.
// Un risultato instabile o mancante lo lascia in attesa (Write resta guarded).
export let rangeRecheck = null; // { controller, before, commit }
export function expectRangeRecheck(pending) { rangeRecheck = pending; }
export function dropRangeRecheck() { rangeRecheck = null; }

const centerLocks = createCenterLocks({
  flag: createTabFlag('sense-center-write-lock-in-tab'),
  modeOf: center => writeLockFor({ center }).mode,
});
export const rangeLocks = createRangeLocks({ flag: createTabFlag('sense-range-write-lock-in-tab') });

export const centerLockFor = key => centerLocks.lockFor(key);
export const rangeLockFor = key => rangeLocks.reasonFor(key);
export const rememberCenterResult = (view, key = deviceKey) => centerLocks.remember(view, key);

export function adoptCenter(view) {
  centerState = view.center;
  lastCenterView = view;
}

// Un esito mostrato nel pannello aggiorna ciò che la pagina sa della RAM.
export function adoptOutcome(view) {
  if (view.center) {
    adoptCenter(view);
    if (view.kind === 'quick' || view.kind === 'guided' || view.recheck) rememberCenterResult(view);
    // Un nuovo esito del centro (Quick, Guided) l'ha misurato dopo il range:
    // il ricontrollo in attesa non serve più.
    if (!view.recheck) {
      rangeRecheck = null;
      if (rangeState?.centerUnchecked) rangeState = { ...rangeState, centerUnchecked: false };
    }
  }
  if (view.range) rangeState = view.range;
}

// Il centro in RAM è stato salvato sul controller collegato.
export function centerSaved() {
  centerLocks.saved(deviceKey);
  centerState = null;
}

// Il controller se n'è andato: i blocchi restano, l'esito mostrato no.
export function forgetOutcomes() {
  centerState = null;
  rangeState = null;
  lastCenterView = null;
  rangeRecheck = null;
}

export function currentWriteLock() {
  // Il blocco del range (WS7) sopravvive allo scollegamento e segue il
  // controller; `rangeState` invece è l'esito mostrato e decade col teardown.
  // Si sommano: basta uno dei due per tenere Write spento.
  const rangeWriteLock = rangeLockFor(deviceKey);
  const centerLock = centerLockFor(deviceKey);
  const range = rangeWriteLock
    ? {
      incomplete: !!rangeState?.incomplete || rangeWriteLock === 'incomplete',
      alreadyClosed: !!rangeState?.alreadyClosed || rangeWriteLock !== 'incomplete',
    }
    : rangeState;
  return writeLockFor({
    center: centerState ?? centerLock?.center ?? null,
    centerReload: centerLock?.reload ? centerLock.mode : false,
    range,
    poisoned: !!ds5?.poisoned,
    needsPowerCycle: powerCycleApplies(),
  });
}

export function rangeLockMessage(reason) {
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
export function setRangeWriteLock(reason, key = deviceKey) {
  rangeLocks.set(reason, key);
  syncRangeLockTitle();
  // Il bottone lo decide il blocco generale di Write (WS5), che include questo:
  // togliere il blocco del range non deve riabilitare Write se un altro motivo
  // (esito catastrofico, asse incollato, sessione da spegnere) lo tiene spento.
  writeLockChanged.emit();
}

export function restoreRangeWriteLock(key, previous) {
  rangeLocks.restore(key, previous);
  syncRangeLockTitle();
  writeLockChanged.emit();
}

export function syncRangeLockTitle() {
  const reason = rangeLockFor(deviceKey);
  $('btn-flash').title = reason ? rangeLockMessage(reason) : '';
}

export function blockedByRangeWriteLock() {
  const reason = rangeLockFor(deviceKey);
  if (!reason) return false;
  toast(rangeLockMessage(reason), 7000);
  return true;
}
