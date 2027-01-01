// "Questo controller va spento prima di qualunque altro comando". La regola e
// lo stato stanno in js/calib/controller-locks.js; qui c'è il legame con il
// controller collegato, il registro e i testi.
//
// Controller con una sessione di calibrazione lasciata aperta (stallo di
// Quick, errore o scollegamento fra calibBegin e calibEnd in Quick o nel
// wizard, Range rifiutato): nessun comando di calibrazione o scrittura finché
// non viene riavviato. Il blocco segue il CONTROLLER, non l'oggetto DS5:
// Disconnect + Connect, un reload o un replug non lo spengono, la sessione
// resta aperta nel firmware e il prossimo calibBegin, rifiutato, verrebbe
// "riparato" con un calibEnd che committa il parziale (anche 0 campioni) senza
// consenso. Si toglie SOLO con un Restart inviato o con la conferma esplicita
// di uno spegnimento: la pagina non distingue uno spegnimento da uno stacco.

import { createPowerCycleLocks } from '../calib/controller-locks.js';
import { MARK } from '../trace/marks.js';
import { diagNote } from './diag-log.js';
import { log, toast } from './dom.js';
import { deviceKey, ds5 } from './session.js';
import { createSignal } from './signal.js';
import { createTabFlag } from './tab-flag.js';
import { markTrace } from './traces.js';

// Dopo un reload il segno vale per QUALUNQUE controller finché ciascuno non
// mostra il proprio riavvio: non dice quanti e quali erano bloccati.
export const powerCycle = createPowerCycleLocks({ flag: createTabFlag('sense-power-cycle-in-tab') });

// Qualcosa che decide se Write è libero è cambiato (qui, in write-lock.js o
// nel pannello dell'esito). save-step.js ridisegna.
export const writeLockChanged = createSignal();

// `key`: chiave letta quando il ciclo è partito, perché il controller può
// essersi staccato nel frattempo e teardown dimentica quella corrente.
export function markPowerCycle(controller, key) {
  powerCycle.mark(controller, key);
  markTrace(controller, MARK.SESSION_LEFT_OPEN);
  diagNote('power-cycle', { lock: 'marked' });
  writeLockChanged.emit();
}

// Riavvio mostrato (Restart confermato dallo scollegamento, o spegnimento
// confermato): toglie SOLO il blocco di quel controller.
export function clearPowerCycle(reason, controller = ds5, key = deviceKey, how = null) {
  if (!powerCycle.clear(controller, key, how)) return;
  diagNote('power-cycle', { lock: 'cleared' });
  if (powerCycle.lockFor(controller, key)) {
    log('Another controller used in this tab still has a calibration pass left open, and this one can’t be told apart from it (its serial number can’t be read): calibration and saving stay blocked.');
  } else {
    log(reason);
  }
  writeLockChanged.emit();
}

// Vale per il controller collegato.
export function powerCycleApplies() {
  return !!ds5 && !!powerCycle.lockFor(ds5, deviceKey);
}

export function blockedForPowerCycle() {
  if (!powerCycleApplies()) return false;
  toast('Restart the controller (Restart button, or hold PS for 10 s) before calibrating or saving again. Disconnecting it doesn’t count.', 6000);
  return true;
}
