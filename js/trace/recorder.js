'use strict';

// Il registratore delle tracce grezze (docs/raw-traces.md, sezioni 3 e 4):
// copia gli input report che arrivano comunque e i marcatori che la pagina gli
// passa. Puro: niente DOM, HID, rete o timer. Il tempo arriva da chi chiama.
//
// Memoria a blocchi di BLOCK_ROWS report, mai per report. Un blocco si scrive
// solo in coda: l'anello degli ultimi 10 s e le tracce tengono riferimenti agli
// stessi blocchi, quindi due corse vicine condividono i report senza copiarli.
//
// Può lanciare: chi lo usa (js/app/traces.js) lo spegne al primo errore. Una
// calibrazione non deve mai dipendere da ciò che succede qui.

import { usableEventTime } from '../calib/sampling.js';
import { TRACE_LIMITS } from './format.js';
import { MARK } from './marks.js';

const BLOCK_ROWS = 512;

export const RECORDER_DEFAULTS = Object.freeze({
  preMs: 10_000,
  postMs: 10_000,
  // Giro di verifica dopo un Range completo: al più questo tempo da rangeEnd.
  lapMs: 60_000,
  // Coda senza report: la chiude un timer della pagina, che non misura nulla.
  silentMs: 12_000,
  maxReports: TRACE_LIMITS.traceReports,
  // I tempi sono i32 in µs (35 minuti): oltre la mezz'ora la traccia si ferma.
  maxTraceMs: 30 * 60_000,
  memoryBytes: 32_000_000,
  // Spazio minimo per iniziare una traccia: circa 4 minuti di report.
  startBytes: 4_000_000,
  maxTraces: 40,
});

const MAX_MARKERS = TRACE_LIMITS.partMarkers * 19;
const MAX_IRREGULAR = TRACE_LIMITS.partIrregular * 19;
const RING_MARKERS = 256;
// Nel preludio restano solo i marcatori che valgono anche fuori da una corsa:
// RUN_START in una traccia è uno solo, il suo.
const keptInRing = code => (code >= MARK.HID_SEND && code <= MARK.HID_FAIL) || code >= MARK.DRIFT_START || code === MARK.COMMITTED;
const isHid = code => code >= MARK.HID_SEND && code <= MARK.HID_FAIL;

function createBlock(rowLen, ordinal) {
  return {
    n: 0, rowLen, ordinal,
    rows: new Uint8Array(BLOCK_ROWS * rowLen),
    times: new Float64Array(BLOCK_ROWS),
    delays: new Int32Array(BLOCK_ROWS),
    bad: new Uint8Array(BLOCK_ROWS),
  };
}
const blockBytes = block => block.rows.length + BLOCK_ROWS * 13;

const clampI32 = v => Math.max(-0x80000000, Math.min(0x7fffffff, v));

// onClosed(trace): una traccia ha finito la coda. Sincrono.
export function createTraceRecorder({ onClosed = () => {}, limits = {} } = {}) {
  const p = { ...RECORDER_DEFAULTS, ...limits };
  let on = false;
  let hidden = false;
  let ordinal = 0;     // report regolari arrivati da quando la pagina è aperta
  let rowLen = 0;      // 0 finché non arriva un report 0x01
  let block = null;    // blocco in scrittura, dell'anello o della traccia o di entrambi
  let ring = [];
  let ringMarkers = [];
  let ringIrregular = [];
  let ringIrregularDropped = 0;
  let current = null;  // la traccia in registrazione o in coda
  let lastReportAt = null;
  let hidSeq = 0;
  let traces = 0;
  let skipped = 0;
  let heldBytes = 0;   // blocchi tenuti da tracce, condivisi contati due volte

  const skip = () => { skipped = Math.min(255, skipped + 1); };

  function emptyRing() {
    ring = [];
    ringMarkers = [];
    ringIrregular = [];
    ringIrregularDropped = 0;
    // Il blocco in corso può contenere report che l'anello non deve più avere.
    block = null;
  }

  function addBlock(trace, b, from) {
    trace.segments.push({ block: b, from, to: null });
    trace.bytes += blockBytes(b);
    heldBytes += blockBytes(b);
  }
  // Da qui la traccia non riceve più report (tetto, o fine).
  function freeze(trace) {
    if (trace.frozen) return;
    trace.frozen = true;
    for (const s of trace.segments) s.to = Math.min(s.to ?? s.block.n, s.block.n);
  }
  function cap(trace) {
    freeze(trace);
    trace.capped = true;
  }

  function close(reason) {
    const trace = current;
    if (!trace) return;
    current = null;
    freeze(trace);
    trace.state = 'closed';
    trace.end = reason;
    onClosed(trace);
  }

  function newBlock(now) {
    block = createBlock(rowLen, ordinal);
    if (!hidden) {
      ring.push(block);
      while (ring.length > 1 && ring[1].times[0] < now - p.preMs) ring.shift();
    }
    if (current && !current.frozen) {
      if (heldBytes + blockBytes(block) > p.memoryBytes) cap(current);
      else addBlock(current, block, 0);
    }
  }

  function irregular(reportId, data, at) {
    const entry = data.byteLength <= TRACE_LIMITS.irregularBytes
      ? { ordinal, at, id: reportId & 0xff, bytes: Uint8Array.from({ length: data.byteLength }, (_, k) => data.getUint8(k)) } : null;
    if (!hidden) {
      while (ringIrregular.length && ringIrregular[0].at < at - p.preMs) ringIrregular.shift();
      if (!ringIrregular.length) ringIrregularDropped = 0;
      if (entry && ringIrregular.length < TRACE_LIMITS.partIrregular) ringIrregular.push(entry);
      else ringIrregularDropped += 1;
    }
    if (!current || current.capped) return;
    if (entry && current.irregular.length < MAX_IRREGULAR) current.irregular.push({ ...entry, i: current.total });
    else current.irregularDropped += 1;
  }

  const rec = {
    get on() { return on; },
    get current() { return current; },
    get skipped() { return skipped; },
    get heldBytes() { return heldBytes; },
    get ringReports() { return ring.reduce((n, b) => n + b.n, 0); },

    // Spento: nessun anello, nessuna traccia in corso.
    setOn(value) {
      if (on === value) return;
      on = value;
      emptyRing();
      if (!on) rec.discard();
    },

    // Un input report, così com'è. È il percorso caldo (~250 Hz).
    report(reportId, data, eventAt, handledAt) {
      const len = data.byteLength;
      const regular = reportId === 0x01 && len >= 1 && len <= TRACE_LIMITS.maxRowLen && (rowLen === 0 || len === rowLen);
      if (!on || (hidden && !current)) {
        if (regular) ordinal += 1;
        return;
      }
      const ok = usableEventTime(eventAt, handledAt);
      const at = ok ? eventAt : handledAt;
      lastReportAt = at;
      if (current?.state === 'tail' && at >= current.tailUntil) close('complete');
      if (!regular) { irregular(reportId, data, at); return; }
      if (rowLen === 0) rowLen = len;
      if (current && !current.frozen && current.total > 0 && at - current.zero > p.maxTraceMs) cap(current);
      if (block === null || block.n === BLOCK_ROWS) newBlock(at);
      const b = block;
      const k = b.n;
      for (let c = 0, o = k * len; c < len; c++, o++) b.rows[o] = data.getUint8(c);
      b.times[k] = at;
      b.delays[k] = ok ? clampI32(Math.round((handledAt - eventAt) * 1000)) : 0;
      if (!ok) b.bad[k] = 1;
      b.n = k + 1;
      ordinal += 1;
      if (current && !current.frozen) {
        if (current.total === 0) { current.zero = at; current.ordinal0 = ordinal - 1; }
        current.total += 1;
        if (current.total >= p.maxReports) cap(current);
      }
    },

    // Inizio di una corsa. Ritorna la traccia, da passare a mark, label e
    // endRun, o null se non si registra (spento, o un limite raggiunto).
    begin({ kind, start = null, owner = null, epoch = null, board = null, fw = null }, now) {
      close('new-run');
      if (!on) return null;
      if (traces >= p.maxTraces || heldBytes + p.startBytes > p.memoryBytes) { skip(); return null; }
      const trace = {
        id: traces, kind, start, owner, epoch, board, fw,
        state: 'run', end: null, capped: false, frozen: false, tailUntil: null,
        rowLen: 1, zero: now, ordinal0: ordinal, total: 0, pre: 0, bytes: 0,
        segments: [], markers: [], irregular: [], markersDropped: 0, irregularDropped: 0,
        event: null, notStarted: null, preflight: null,
      };
      traces += 1;
      // Il preludio: i report dell'anello degli ultimi `preMs`.
      const since = now - p.preMs;
      if (block !== null && ring.at(-1) !== block) block = null; // pagina nascosta: niente anello
      for (const b of ring) {
        let from = 0;
        if (!trace.segments.length) while (from < b.n && b.times[from] < since) from += 1;
        if (from === b.n && b !== block) continue;
        if (trace.total === 0 && from < b.n) { trace.zero = b.times[from]; trace.ordinal0 = b.ordinal + from; }
        addBlock(trace, b, from);
        trace.total += b.n - from;
      }
      trace.pre = trace.total;
      for (const m of ringMarkers) {
        if (m.at >= since && m.ordinal >= trace.ordinal0) trace.markers.push({ ...m, i: m.ordinal - trace.ordinal0 });
      }
      for (const r of ringIrregular) {
        if (r.at >= since && r.ordinal >= trace.ordinal0) trace.irregular.push({ ...r, i: r.ordinal - trace.ordinal0 });
      }
      trace.irregularDropped = ringIrregularDropped;
      current = trace;
      rec.mark(MARK.RUN_START, { quick: 1, guided: 2, range: 3 }[kind] ?? 0, 0, 0, now);
      return trace;
    },

    // Marcatore nella traccia in corso (e nell'anello, per quelli che valgono
    // anche da soli). Per HID_*, `b` è il numero del comando: si conta qui.
    mark(code, a, b, v, now) {
      if (!on) return;
      if (isHid(code)) {
        if (code === MARK.HID_SEND || (code === MARK.HID_FAIL && v === 5)) hidSeq += 1;
        b = hidSeq;
      }
      const m = { ordinal, at: now, code, a: a & 0xff, b, v: v >>> 0, i: 0 };
      if (!hidden && keptInRing(code)) {
        if (ringMarkers.length >= RING_MARKERS) ringMarkers.shift();
        ringMarkers.push(m);
      }
      if (!current) return;
      if (current.markers.length >= MAX_MARKERS) current.markersDropped += 1;
      else current.markers.push({ ...m, i: current.total });
    },

    // La corsa ha il suo esito: comincia la coda. Con `lap` (Range completo) la
    // coda aspetta la fine del giro di verifica, endLap.
    endRun(trace, now, { lap = false } = {}) {
      if (!trace || trace !== current || trace.state !== 'run') return;
      rec.mark(MARK.RUN_END, 0, 0, 0, now);
      trace.state = 'tail';
      trace.lapUntil = lap ? now + p.lapMs : null;
      trace.tailUntil = lap ? trace.lapUntil : now + p.postMs;
      trace.tailFrom = now;
      if (hidden) close('hidden');
    },
    endLap(now) {
      if (current?.state !== 'tail' || current.lapUntil === null) return;
      current.tailUntil = Math.min(current.lapUntil, now + p.postMs);
    },

    // Chiamata dal timer della pagina: true se la coda aspetta ancora report.
    tailAlive(trace, now) {
      if (trace !== current || trace.state !== 'tail') return false;
      if (now - Math.max(lastReportAt ?? -Infinity, trace.tailFrom) < p.silentMs) return true;
      close('no-reports');
      return false;
    },

    setHidden(value, now) {
      if (hidden === value) return;
      rec.mark(MARK.PAGE_HIDDEN, value ? 1 : 0, 0, 0, now);
      if (value) {
        if (current?.state === 'tail') close('hidden');
        emptyRing();
      } else block = null; // il prossimo report apre un blocco anche per l'anello
      hidden = value;
    },

    disconnect(now) {
      if (current) rec.mark(MARK.DISCONNECT, 0, 0, 0, now);
      close('disconnect');
      emptyRing();
      rowLen = 0;
      lastReportAt = null;
    },

    // "Don't share" o recorder spento: la traccia in corso non esce mai.
    discard() {
      const trace = current;
      current = null;
      if (trace) { trace.state = 'discarded'; rec.release(trace); }
    },

    // La traccia non serve più (spedita o scartata): i blocchi tornano liberi.
    release(trace) {
      heldBytes -= trace.bytes;
      trace.bytes = 0;
      trace.segments = [];
      trace.markers = [];
      trace.irregular = [];
    },
    noteSkipped: skip,
  };
  return rec;
}
