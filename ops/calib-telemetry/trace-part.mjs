// Lettore di una parte di traccia grezza (docs/raw-traces.md, sezione 6), per i
// test, i file esportati da localhost e gli strumenti locali. Severo: lancia al
// primo byte fuori posto, con le stesse regole del servizio.
import { crc32, inflateRawSync } from 'node:zlib';
import { TRACE_LIMITS, validateTraceHeader } from '../../js/trace/format.js';

const fail = message => { throw new Error(`trace part: ${message}`); };

// Un solo membro gzip senza campi facoltativi, come lo scrive
// CompressionStream, e niente dopo.
function gunzipOne(bytes, limit) {
  if (bytes.length < 18 || bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 8 || bytes[3] !== 0) fail('not plain gzip');
  let buffer, engine;
  try { ({ buffer, engine } = inflateRawSync(bytes.subarray(10), { info: true, maxOutputLength: limit })); } catch (error) { fail(`gzip: ${error.message}`); }
  const end = 10 + engine.bytesWritten;
  if (end + 8 !== bytes.length) fail('bytes after the gzip member');
  if (bytes.readUInt32LE(end) !== crc32(buffer) || bytes.readUInt32LE(end + 4) !== buffer.length) fail('gzip trailer');
  return buffer;
}

export function openPart(input) {
  const b = ArrayBuffer.isView(input) ? Buffer.from(input.buffer, input.byteOffset, input.byteLength) : Buffer.from(input);
  if (b.length < 20) fail('shorter than the prefix');
  if (b.length > TRACE_LIMITS.partBytes) fail('too large');
  if (b.toString('latin1', 0, 4) !== 'SCRT') fail('wrong magic');
  if (b[4] !== 1) fail('unknown container version');
  const method = b[5];
  if (method > 1) fail('unknown method');
  const H = b.readUInt16LE(6), U = b.readUInt32LE(8), Z = b.readUInt32LE(12), crc = b.readUInt32LE(16);
  if (H < 2 || H > TRACE_LIMITS.headerBytes) fail('header length');
  if (U > TRACE_LIMITS.payloadBytes) fail('payload length');
  if (b.length !== 20 + H + Z) fail('body length');
  if (method === 0 && U !== Z) fail('stored length');
  let header;
  try { header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(20, 20 + H))); } catch { fail('header is not JSON'); }
  const error = validateTraceHeader(header);
  if (error) fail(error);
  const sent = b.subarray(20 + H);
  const payload = method === 0 ? sent : gunzipOne(sent, Math.max(1, U));
  if (payload.length !== U) fail('payload length');
  if (crc32(payload) !== crc) fail('CRC');
  return { method, header, payload };
}

// → { method, header, payload, rows: Buffer (n × rowLen), times, delays, markers, irregular }
export function decodePart(input) {
  const { method, header, payload } = openPart(input);
  const { reports: n, rowLen: L } = header;
  let at = n * (L + 8);
  if (payload.length < at + header.markers * 16) fail('payload shorter than its counts');
  const rows = Buffer.alloc(n * L);
  for (let c = 0; c < L; c++) for (let k = 0, v = 0; k < n; k++) rows[k * L + c] = v = (v + payload[c * n + k]) & 0xff;
  const planes = from => Int32Array.from({ length: n }, (_, k) => payload[from + k] | payload[from + n + k] << 8
    | payload[from + 2 * n + k] << 16 | payload[from + 3 * n + k] << 24);
  const times = planes(n * L);
  for (let k = 1; k < n; k++) times[k] += times[k - 1];
  const delays = planes(n * (L + 4));
  const markers = [];
  for (let k = 0; k < header.markers; k++, at += 16) {
    markers.push({ i: payload.readUInt32LE(at), t: payload.readInt32LE(at + 4), code: payload[at + 8], a: payload[at + 9],
      b: payload.readUInt16LE(at + 10), v: payload.readUInt32LE(at + 12) });
  }
  const irregular = [];
  for (let k = 0; k < header.irregular; k++) {
    if (at + 12 > payload.length) fail('irregular report cut short');
    const len = payload[at + 9];
    if (len > TRACE_LIMITS.irregularBytes || payload.readUInt16LE(at + 10) !== 0 || at + 12 + len > payload.length) fail('irregular report');
    irregular.push({ i: payload.readUInt32LE(at), t: payload.readInt32LE(at + 4), id: payload[at + 8], bytes: payload.subarray(at + 12, at + 12 + len) });
    at += 12 + len;
  }
  if (at !== payload.length) fail('bytes left over');
  return { method, header, payload, rows, times, delays, markers, irregular };
}
