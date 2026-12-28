// Il titolo della scheda quando una calibrazione gira in background.

import { toast } from './dom.js';
import { ops } from './session.js';

// Scritto qui, non letto dalla pagina: su /de/ il titolo è già tradotto.
const BASE_TITLE = 'Sense Calibrator: PS5 Stick Drift Test & DualSense Calibration';
let awayDuringOp = false;
// Il range dice la sua: chi lo possiede registra qui come si chiama.
let busyTitle = () => 'Calibrating… don’t touch';
export function nameBusyTitle(fn) { busyTitle = fn; }
export function syncBusyTitle() {
  if (document.hidden) {
    if (ops.busy) {
      awayDuringOp = true;
      document.title = busyTitle();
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
