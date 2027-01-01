'use strict';

// Codici dei marcatori di una traccia grezza (docs/raw-traces.md, sezione 4).
// Se ne possono aggiungere: un lettore accetta quelli che non conosce.
// A parte, senza import, perché li usa anche js/calib/quick.js.
export const MARK = Object.freeze({
  RUN_START: 0x01, RUN_END: 0x02, COMMITTED: 0x03, SESSION_LEFT_OPEN: 0x04,
  HID_SEND: 0x10, HID_SENT: 0x11, HID_REPLY: 0x12, HID_FAIL: 0x13,
  Q_SETTLE: 0x20, Q_BASELINE: 0x21, Q_BASELINE_END: 0x22, Q_HOLD: 0x23, Q_HOLD_END: 0x24, Q_REFERENCE: 0x25,
  Q_GATE_TIMEOUT: 0x26, Q_STALL: 0x27, Q_VERIFY: 0x28, Q_VERIFY_END: 0x29,
  G_SETTLE: 0x40, G_BASELINE: 0x41, G_BASELINE_END: 0x42, G_WAIT: 0x43, G_WAIT_END: 0x44, G_CORNER: 0x45,
  G_ESCAPE: 0x46, G_STOP: 0x47, G_VERIFY: 0x48, G_VERIFY_END: 0x49,
  R_CAN_FINISH: 0x60, R_FINISH: 0x61, R_CHECK: 0x62, R_CHECK_END: 0x63,
  DRIFT_START: 0x70, DRIFT_END: 0x71, PAGE_HIDDEN: 0x72, POISONED: 0x73, DISCONNECT: 0x74,
});
