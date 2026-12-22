// La memoria non volatile (NVS) del controller: cosa ha risposto l'ultima
// lettura, il chip che lo dice e il cancello prima di ogni calibrazione.

import { isOldFirmware, parseBuildDate, POISONED_MESSAGE } from '../ds5.js';
import { diagNote } from './diag-log.js';
import { $, toast } from './dom.js';
import { deviceInfo, ds5, ops } from './session.js';

const NV_CHIP_TITLE = 'State of the controller\'s non-volatile memory';
const NV_LOCKED_MESSAGE = 'The controller’s memory is locked, as it normally is: calibrations stay temporary until you write them to memory.';
export const NV_UNLOCKED_MESSAGE = 'Memory unlocked: changes may be permanent. Restart the controller.';
export const NV_UNKNOWN_STATE_MESSAGE = 'The controller did not report its memory state. Calibration is allowed, but changes may not be temporary.';
export const NV_PENDING_MESSAGE = 'The controller has a save pending: restart it (Restart button) before calibrating.';

// Stato della memoria letto alla connessione (e dopo ogni flash). Solo lettura:
// alla connessione non si scrive nulla, nemmeno il lock automatico di upstream
// (rimandato finché la verifica hardware H3 non lo giustifica).
export let nvStatus = null;
// Ultimo stato mostrato nel chip (incluso 'poisoned'): lo usa il testo dell'esito
// rapido, che consiglia lo spegnimento solo se è 'locked'.
export let lastNvStatus = null;

export function setNvChip(nv) {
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
export function calibrationAllowed() {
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

// Il controller se n'è andato: nessuno stato letto vale per il prossimo.
export function forgetNv() {
  nvStatus = null;
  oldFirmwareAck = false;
  setNvChip(null);
}

export async function refreshNv(controller = ds5) {
  if (!controller) return;
  const nv = await controller.queryNvStatus();
  // Il controller può essere cambiato durante l'attesa: il chip è del nuovo.
  if (ds5 !== controller) return nv;
  nvStatus = nv.status;
  setNvChip(controller.poisoned ? { status: 'poisoned' } : nv);
  diagNote('nv', { nv: nv.status });
  return nv;
}
