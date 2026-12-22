// Normalizzazione e confronto delle risposte e dei log.
//
// Una risposta grezza diventa una "vista" confrontabile: status, header (nomi in
// minuscolo, ordine fra nomi irrilevante, valori ripetuti in ordine) e corpo
// (testo esatto, salvo le normalizzazioni DICHIARATE nel passo con opts.norm).
//
// Ignorati SOLO: Date, Connection, Keep-Alive, Transfer-Encoding (framing e
// hop-by-hop). `ratelimit` (t=), `ratelimit-reset` e `retry-after` hanno
// tolleranza di 1 secondo. ETag e Content-Length si ignorano solo nei passi con
// corpo normalizzato per valori casuali o temporali (norm: 'code', 'uptime', o
// una risposta 429 con "Wait N seconds").

const IGNORED_HEADERS = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding']);
const TIME_HEADERS = new Set(['ratelimit', 'ratelimit-reset', 'retry-after']);
const CODE_RE = /SC-[A-Z2-7]{8}/g;

/** Testo del buffer: UTF-8 se valido, altrimenti latin1 marcato (nessuna collisione di byte non validi). */
export function decodeBuf(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return `<non-utf8 latin1:${buf.toString('latin1')}>`;
  }
}

/** Registra/mappa i codici SC-… in `<code#N>` nell'ordine di apparizione nel caso. */
export function mapCodes(text, codes) {
  return text.replace(CODE_RE, (c) => {
    if (!codes.has(c)) codes.set(c, `<code#${codes.size + 1}>`);
    return codes.get(c);
  });
}

export function viewOf(resp, opts, sess) {
  if (resp.noResponse) return { noResponse: resp.noResponse };
  const norm = new Set(opts.norm ?? []);
  // /health: l'uptime cambia a ogni risposta (corpo, ETag e Content-Length derivati)
  if (/^(?:https?:\/\/[^/]+)?\/health\/?(?:\?.*)?$/i.test(String(resp.target ?? '')) && resp.status === 200) norm.add('uptime');
  let body = decodeBuf(resp.body);
  const retryAfter = resp.headers.find(([k]) => k.toLowerCase() === 'retry-after')?.[1];
  const extra = {};
  let dropLen = false;
  if (norm.has('code')) {
    body = mapCodes(body, sess.codes);
    dropLen = true;
  }
  if (norm.has('uptime')) {
    body = body.replace(/"uptime":[0-9.eE+-]+/, '"uptime":<uptime>');
    dropLen = true;
  }
  const wait = /Wait (\d+) seconds/.exec(body);
  if (wait) {
    // "Wait N seconds" dipende dal tempo: si confronta col Retry-After della STESSA risposta.
    extra.waitMatchesRetryAfter = retryAfter !== undefined && Math.abs(Number(wait[1]) - Number(retryAfter)) <= 0;
    body = body.replace(/Wait \d+ seconds/, 'Wait <n> seconds');
    dropLen = true;
  }
  if (opts.mapBody) body = opts.mapBody(body);

  // 507 giornaliero: Retry-After e' "fino a mezzanotte UTC", un istante assoluto: A e B girano in momenti diversi.
  let midnightRetry = false;
  if (resp.status === 507 && retryAfter !== undefined && resp.at) {
    const next = (Math.floor(resp.at / 86_400_000) + 1) * 86_400_000;
    midnightRetry = Math.abs(resp.at + Number(retryAfter) * 1000 - next) <= 2500;
  }
  const headers = {};
  for (const [rawName, value] of resp.headers) {
    const name = rawName.toLowerCase();
    if (IGNORED_HEADERS.has(name)) continue;
    if (dropLen && (name === 'etag' || name === 'content-length')) continue;
    if (opts.dropHeaders?.includes(name)) continue;
    (headers[name] ??= []).push(name === 'retry-after' && midnightRetry ? '<fino a mezzanotte UTC (+-2 s)>' : value);
  }
  const view = { status: resp.status, headers, body };
  if (resp.statusText !== undefined && opts.statusText) view.statusText = resp.statusText;
  if (resp.malformed) view.malformed = true;
  if (resp.truncated) view.truncated = true;
  if (resp.trailing) view.trailingBytes = resp.trailing;
  if (opts.showClosed) view.closedByServer = !!resp.closedByServer;
  Object.assign(view, extra);
  return view;
}

// ---------------------------------------------------------------------------
// Log del server
// ---------------------------------------------------------------------------

/**
 * Righe di log che contano: quelle con `[calib-telemetry]` o `[unhandled]`.
 * Si tolgono timestamp iniziali e percorsi della sandbox; nelle righe [unhandled] 5xx
 * si toglie lo stack (` Error: boom: …` e frame ` at …`), perché non è replicabile.
 */
export function normalizeLogLines(text, replacements) {
  const out = [];
  for (let line of text.split('\n')) {
    if (!line.includes('[calib-telemetry]') && !line.includes('[unhandled]')) continue;
    line = line.replace(/^\s*\[?\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?\]?[:\s-]*/, '');
    for (const [from, to] of replacements) line = line.split(from).join(to);
    const m = /^(\[unhandled\] \S+ 5\d\d )([\s\S]*)$/.exec(line);
    if (m) {
      // lo stack inizia con "Error: boom: …" dopo il messaggio (separato da
      // uno spazio, ma il messaggio puo' finire con spazi o NEL)
      const i = m[2].search(/\s+Error: boom: /);
      line = m[1] + (i >= 0 ? m[2].slice(0, i) : m[2].replace(/ +at \S[\s\S]*$/, ''));
    }
    out.push(line);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Confronto
// ---------------------------------------------------------------------------

const pretty = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));

function numsOf(s) {
  return [...String(s).matchAll(/\d+/g)].map((m) => Number(m[0]));
}

/** Uguaglianza di un header temporale: stessa struttura, numeri esatti salvo `t=`/valore di retry (±1). */
function timeHeaderEqual(name, a, b) {
  if (a === b) return true;
  if (name === 'ratelimit') {
    const strip = (s) => s.replace(/;t=\d+/, ';t=#');
    if (strip(a) !== strip(b)) return false;
    const ta = /;t=(\d+)/.exec(a);
    const tb = /;t=(\d+)/.exec(b);
    return !!ta && !!tb && Math.abs(Number(ta[1]) - Number(tb[1])) <= 1;
  }
  const na = numsOf(a);
  const nb = numsOf(b);
  return na.length === 1 && nb.length === 1 && /^\d+$/.test(a) && /^\d+$/.test(b) && Math.abs(na[0] - nb[0]) <= 1;
}

function lineDiff(a, b, maxLines = 6) {
  const A = a.split('\n');
  const B = b.split('\n');
  let s = 0;
  while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let ea = A.length - 1;
  let eb = B.length - 1;
  while (ea >= s && eb >= s && A[ea] === B[eb]) { ea--; eb--; }
  const cut = (arr, from, to) => {
    const seg = arr.slice(from, to + 1);
    const clipped = seg.slice(0, maxLines).map((l) => (l.length > 400 ? `${l.slice(0, 400)}... (${l.length} car.)` : l));
    if (seg.length > maxLines) clipped.push(`... (+${seg.length - maxLines} righe)`);
    return clipped;
  };
  const out = [];
  if (s > 0) out.push(`  (identiche le prime ${s} righe)`);
  for (const l of cut(A, s, ea)) out.push(`  A- ${l}`);
  for (const l of cut(B, s, eb)) out.push(`  B+ ${l}`);
  return out;
}

const clip = (v) => {
  const s = typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v) ?? 'undefined';
  return s.length > 300 ? `${s.slice(0, 300)}... (${s.length} car.)` : s;
};

/** Differenze fra due valori JSON, una riga per foglia che cambia, con il percorso. */
function jsonDiff(a, b, p, out) {
  if (JSON.stringify(a) === JSON.stringify(b)) return;
  const isObj = (x) => x && typeof x === 'object';
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${p}: lunghezza A=${a.length} B=${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) jsonDiff(a[i], b[i], `${p}[${i}]`, out);
    for (let i = b.length; i < a.length; i++) out.push(`${p}[${i}]: solo in A = ${clip(a[i])}`);
    for (let i = a.length; i < b.length; i++) out.push(`${p}[${i}]: solo in B = ${clip(b[i])}`);
    return;
  }
  if (isObj(a) && isObj(b) && !Array.isArray(a) && !Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(k in b)) out.push(`${p}.${k}: solo in A = ${clip(a[k])}`);
      else if (!(k in a)) out.push(`${p}.${k}: solo in B = ${clip(b[k])}`);
      else jsonDiff(a[k], b[k], `${p}.${k}`, out);
    }
    return;
  }
  out.push(`${p}:\n    A = ${clip(a)}\n    B = ${clip(b)}`);
}

/** Diff fra due note (valori JSON arbitrari). */
export function diffValues(a, b) {
  const out = [];
  jsonDiff(a, b, '$', out);
  return out.slice(0, 40).concat(out.length > 40 ? [`... (+${out.length - 40} differenze)`] : []);
}

/** A = riferimento (Node), B = candidato. Ritorna le differenze come righe di testo. */
export function compareViews(a, b) {
  const diffs = [];
  if (a.note !== undefined || b.note !== undefined) {
    const d = diffValues(a.note, b.note);
    if (d.length) diffs.push('valore:', ...d);
    return diffs;
  }
  if (a.noResponse !== undefined || b.noResponse !== undefined) {
    if (a.noResponse !== b.noResponse) diffs.push(`senza risposta: A=${JSON.stringify(a.noResponse ?? null)} B=${JSON.stringify(b.noResponse ?? null)}`);
    if (a.noResponse === undefined || b.noResponse === undefined) {
      const r = a.noResponse === undefined ? a : b;
      diffs.push(`  (l'altro lato ha risposto ${r.status})`);
    }
    return diffs;
  }
  if (a.status !== b.status) diffs.push(`status: A=${a.status} B=${b.status}`);
  const names = new Set([...Object.keys(a.headers), ...Object.keys(b.headers)]);
  for (const n of [...names].sort()) {
    const va = a.headers[n];
    const vb = b.headers[n];
    // 400/431 del parser HTTP (richiesta malformata, nessun corpo): hyper
    // scrive `content-length: 0`, llhttp no. Deviazione nota (DEVIAZIONI.md).
    if (!va && n === 'content-length' && a.status === b.status && [400, 431].includes(a.status) && a.body === '' && b.body === '' && vb.length === 1 && vb[0] === '0') continue;
    if (!va) { diffs.push(`header ${n}: presente solo in B = ${JSON.stringify(vb)}`); continue; }
    if (!vb) { diffs.push(`header ${n}: presente solo in A = ${JSON.stringify(va)}`); continue; }
    const ja = va.join(' | ');
    const jb = vb.join(' | ');
    if (ja === jb) continue;
    if (TIME_HEADERS.has(n) && va.length === 1 && vb.length === 1 && timeHeaderEqual(n, va[0], vb[0])) continue;
    diffs.push(`header ${n}:\n    A = ${ja}\n    B = ${jb}`);
  }
  for (const k of ['statusText', 'malformed', 'truncated', 'trailingBytes', 'closedByServer', 'waitMatchesRetryAfter']) {
    if (a[k] !== b[k]) diffs.push(`${k}: A=${JSON.stringify(a[k])} B=${JSON.stringify(b[k])}`);
  }
  if (a.body !== b.body) diffs.push('corpo:', ...lineDiff(String(a.body), String(b.body)));
  return diffs;
}
