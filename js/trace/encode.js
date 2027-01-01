'use strict';

// Da una traccia chiusa (js/trace/recorder.js) alle parti da spedire
// (docs/raw-traces.md, sezione 6). Puro: orologio, pausa e compressore sono
// passati da chi chiama. Lavora a fette: `breathe()` viene attesa fra una
// colonna e l'altra e fra un pezzo e l'altro, e decide lei se cedere il passo.

import {
  IRREGULAR_HEAD_BYTES, MARKER_BYTES, METHOD_GZIP, METHOD_STORED, partsFor, PREFIX_BYTES, reportsInPart, TRACE_LIMITS,
  validateTraceHeader,
} from './format.js';
import { MARK } from './marks.js';

const PIECE_BYTES = 32_768;
const SCAN_ROWS = 2048;

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
// Come zlib: crc32(bytes) da capo, o crc32(pezzo, crcPrecedente).
export function crc32(bytes, previous = 0) {
  let c = ~previous;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

const micros = ms => Math.max(-0x80000000, Math.min(0x7fffffff, Math.round(ms * 1000)));

// Marcatori e report irregolari di ogni parte, con i tetti per parte. Va fatto
// sull'intera traccia: i conteggi degli scarti stanno in ogni intestazione.
export function planTrace(trace) {
  const parts = partsFor(trace.total);
  const partOf = i => Math.min(parts - 1, Math.floor(i / TRACE_LIMITS.partReports));
  const split = (list, max) => {
    const out = Array.from({ length: parts }, () => []);
    let dropped = 0;
    for (const item of list) {
      const into = out[partOf(item.i)];
      if (into.length < max) into.push(item);
      else dropped += 1;
    }
    return { out, dropped };
  };
  const markers = split(trace.markers, TRACE_LIMITS.partMarkers);
  const irregular = split(trace.irregular, TRACE_LIMITS.partIrregular);
  const firstHid = trace.markers.find(m => m.code >= MARK.HID_SEND && m.code <= MARK.HID_FAIL)?.b ?? 0;
  let badTimes = 0;
  for (const { block, from, to } of trace.segments) for (let k = from; k < to; k++) badTimes += block.bad[k];
  return {
    parts, firstHid, badTimes, markers: markers.out, irregular: irregular.out,
    markersDropped: trace.markersDropped + markers.dropped,
    irregularDropped: trace.irregularDropped + irregular.dropped,
    rowLen: trace.total > 0 ? trace.segments.find(s => s.to > s.from).block.rowLen : 1,
  };
}

export function headerFor(trace, plan, part, { scope, sid, app, skipped }) {
  return {
    v: 1, scope, sid, app,
    board: trace.event ? trace.event.board : trace.board,
    fw: trace.event ? trace.event.fw : trace.fw,
    kind: trace.kind, start: trace.start,
    trace: trace.id, part, parts: plan.parts,
    reports: reportsInPart(trace.total, part), reportsTotal: trace.total,
    rowLen: plan.rowLen,
    ordinal0: trace.ordinal0 + part * TRACE_LIMITS.partReports,
    pre: trace.pre,
    markers: plan.markers[part].length, irregular: plan.irregular[part].length,
    markersDropped: plan.markersDropped, irregularDropped: plan.irregularDropped, badTimes: plan.badTimes,
    end: trace.end, capped: trace.capped, skipped,
    event: trace.event, notStarted: trace.notStarted, preflight: trace.preflight,
  };
}

// Le righe [start, start + n) della traccia, come fette dei blocchi.
function slicesOf(trace, start, n) {
  const out = [];
  let at = 0;
  for (const { block, from, to } of trace.segments) {
    const a = Math.max(from, from + start - at);
    const b = Math.min(to, from + start + n - at);
    if (b > a) out.push({ block, from: a, to: b });
    at += to - from;
  }
  return out;
}

export async function layoutPart(trace, plan, part, breathe = async () => {}) {
  const n = reportsInPart(trace.total, part);
  const L = plan.rowLen;
  const slices = slicesOf(trace, part * TRACE_LIMITS.partReports, n);
  const markers = plan.markers[part];
  const irregular = plan.irregular[part];
  const size = n * (L + 8) + markers.length * MARKER_BYTES
    + irregular.reduce((sum, r) => sum + IRREGULAR_HEAD_BYTES + r.bytes.length, 0);
  const out = new Uint8Array(size);
  let o = 0;
  for (let c = 0; c < L; c++) {
    let prev = 0;
    for (const { block, from, to } of slices) {
      const { rows } = block;
      for (let k = from; k < to; k++) {
        const v = rows[k * L + c];
        out[o++] = v - prev;
        prev = v;
      }
    }
    await breathe();
  }
  // Interi a 32 bit in quattro piani: prima tutti i byte bassi, poi i seguenti.
  const planes = async valueAt => {
    let k = 0;
    for (const { block, from, to } of slices) {
      for (let r = from; r < to; r++, k++) {
        const v = valueAt(block, r);
        out[o + k] = v;
        out[o + n + k] = v >> 8;
        out[o + 2 * n + k] = v >> 16;
        out[o + 3 * n + k] = v >> 24;
        if (k % SCAN_ROWS === SCAN_ROWS - 1) await breathe();
      }
    }
    o += 4 * n;
  };
  let last = 0;
  await planes((block, r) => {
    const t = micros(block.times[r] - trace.zero);
    const d = t - last;
    last = t;
    return d;
  });
  await planes((block, r) => block.delays[r]);
  const view = new DataView(out.buffer);
  for (const m of markers) {
    const hid = m.code >= MARK.HID_SEND && m.code <= MARK.HID_FAIL;
    view.setUint32(o, m.i, true);
    view.setInt32(o + 4, micros(m.at - trace.zero), true);
    out[o + 8] = m.code;
    out[o + 9] = m.a;
    view.setUint16(o + 10, hid ? m.b - plan.firstHid : m.b, true);
    view.setUint32(o + 12, m.v, true);
    o += MARKER_BYTES;
  }
  for (const r of irregular) {
    view.setUint32(o, r.i, true);
    view.setInt32(o + 4, micros(r.at - trace.zero), true);
    out[o + 8] = r.id;
    out[o + 9] = r.bytes.length;
    out.set(r.bytes, o + IRREGULAR_HEAD_BYTES);
    o += IRREGULAR_HEAD_BYTES + r.bytes.length;
  }
  return out;
}

async function gzip(payload, CompressionStream, breathe) {
  const stream = new CompressionStream('gzip');
  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();
  const pieces = [];
  const drained = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      pieces.push(value);
    }
  })();
  drained.catch(() => {}); // lo stesso errore arriva anche dal lato di scrittura
  try {
    for (let at = 0; at < payload.length; at += PIECE_BYTES) {
      await writer.write(payload.subarray(at, at + PIECE_BYTES));
      await breathe();
    }
    await writer.close();
    await drained;
  } catch (error) {
    writer.abort(error).catch(() => {});
    throw error;
  }
  const out = new Uint8Array(pieces.reduce((n, piece) => n + piece.length, 0));
  let o = 0;
  for (const piece of pieces) { out.set(piece, o); o += piece.length; }
  return out;
}

// Una parte pronta da spedire (Uint8Array). Senza compressore, o se fallisce,
// o se non conviene, gli stessi byte non compressi: mai meno precisione. Un
// errore con `cancelled` (la revoca, da `breathe`) passa oltre.
export async function encodePart(trace, plan, part, context, { breathe = async () => {}, CompressionStream = null } = {}) {
  const header = headerFor(trace, plan, part, context);
  const error = validateTraceHeader(header);
  if (error) throw new Error(`trace header: ${error}`);
  const payload = await layoutPart(trace, plan, part, breathe);
  let crc = 0;
  for (let at = 0; at < payload.length; at += PIECE_BYTES) {
    crc = crc32(payload.subarray(at, at + PIECE_BYTES), crc);
    await breathe();
  }
  let sent = payload;
  if (CompressionStream && payload.length) {
    try {
      const packed = await gzip(payload, CompressionStream, breathe);
      if (packed.length < payload.length) sent = packed;
    } catch (failure) {
      if (failure?.cancelled) throw failure;
    }
  }
  const head = new TextEncoder().encode(JSON.stringify(header));
  const body = new Uint8Array(PREFIX_BYTES + head.length + sent.length);
  const view = new DataView(body.buffer);
  body.set([0x53, 0x43, 0x52, 0x54, 1, sent === payload ? METHOD_STORED : METHOD_GZIP]);
  view.setUint16(6, head.length, true);
  view.setUint32(8, payload.length, true);
  view.setUint32(12, sent.length, true);
  view.setUint32(16, crc, true);
  body.set(head, PREFIX_BYTES);
  body.set(sent, PREFIX_BYTES + head.length);
  if (head.length > TRACE_LIMITS.headerBytes || body.length > TRACE_LIMITS.partBytes) throw new Error('trace part too large');
  return body;
}
