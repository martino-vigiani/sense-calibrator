'use strict';

// Il contenitore binario di una traccia grezza (docs/raw-traces.md, sezione 6):
// costanti, codici dei marcatori e controllo dell'intestazione. Puro: niente
// DOM, niente rete, niente HID.
//
// Contratto: ops/calib-telemetry/contract/traces-v1.schema.json, copiato in
// traces-schema.js. L'intestazione passa dallo stesso validatore del servizio
// prima di lasciare il browser, evento v2 compreso.

import { validateEventV2, validateSchema } from '../telemetry-v2.js';
import { TRACES_V1_SCHEMA } from './traces-schema.js';

export const TRACE_LIMITS = Object.freeze({
  partReports: 12_000,
  traceReports: 225_000,
  partMarkers: 4096,
  partIrregular: 32,
  irregularBytes: 128,
  maxRowLen: 64,
  payloadBytes: 960_000,
  headerBytes: 16_384,
  partBytes: 1_000_000,
});
export const PREFIX_BYTES = 20;
export const MARKER_BYTES = 16;
export const IRREGULAR_HEAD_BYTES = 12;
export const METHOD_STORED = 0;
export const METHOD_GZIP = 1;

// Codici dei marcatori (sezione 4). Un lettore accetta quelli che non conosce.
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

export const partsFor = total => Math.max(1, Math.ceil(total / TRACE_LIMITS.partReports));
export const reportsInPart = (total, part) => Math.min(TRACE_LIMITS.partReports, total - part * TRACE_LIMITS.partReports);

// null se l'intestazione rispetta il contratto, altrimenti il primo errore. Le
// regole fra campi sono quelle elencate nella descrizione dello schema.
export function validateTraceHeader(header) {
  const error = validateSchema(header, TRACES_V1_SCHEMA);
  if (error) return error;
  const { kind, event, part, parts, reports, reportsTotal } = header;
  if (part >= parts) return '$.part: must be below parts';
  if (parts !== partsFor(reportsTotal)) return '$.parts: does not match reportsTotal';
  if (reports !== reportsInPart(reportsTotal, part)) return '$.reports: does not match the part';
  if (header.pre > reportsTotal) return '$.pre: above reportsTotal';
  if ((header.start !== null) !== (kind === 'quick')) return '$.start: is for quick only';
  if (header.notStarted !== null && (kind !== 'guided' || event !== null)) return '$.notStarted: needs a guided without event';
  if (header.preflight !== null && kind !== 'quick') return '$.preflight: is for quick only';
  if (event !== null) {
    const eventError = validateEventV2(event);
    if (eventError) return `$.event${eventError.slice(1)}`;
    if (event.type !== kind || event.sid !== header.sid || event.board !== header.board || event.fw !== header.fw) {
      return '$.event: does not match the header';
    }
  }
  return null;
}
