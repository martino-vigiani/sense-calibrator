'use strict';

// Il contenitore binario di una traccia grezza (docs/raw-traces.md, sezione 6):
// costanti e controllo dell'intestazione. Puro: niente DOM, rete o HID.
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
