// Client HTTP del banco di parità, a livello di socket (node:net).
//
// Serve per mandare byte esatti: header ripetuti, Content-Length sbagliati o
// assenti, chunked, URL con byte non ASCII, metodi strani, forma assoluta
// dell'URL. Una connessione per richiesta (Connection: close) salvo `sequence`
// (keep-alive e pipelining).
//
// Risposta: { status, statusText, headers: [[nome, valore]...], body: Buffer,
//             closed, trailing }  oppure  { noResponse: motivo, raw: Buffer }

import net from 'node:net';

const CRLF = '\r\n';
const enc = (v) => (Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'latin1'));

/**
 * Costruisce i byte di una richiesta.
 *  spec.method, spec.target (string UTF-8 | Buffer grezzo), spec.version
 *  spec.headers: array di [nome, valore] oppure oggetto (valore array = ripetuto)
 *  spec.host: stringa | null (omette) ; default 127.0.0.1:porta
 *  spec.body: Buffer | string(utf8) ; spec.chunks: array di Buffer|string
 *  spec.contentLength: undefined (auto se body) | null (omette) | valore
 *  spec.keepAlive: false (default) aggiunge Connection: close
 *  spec.raw: byte esatti, ignora tutto il resto
 */
export function buildRequest(port, spec) {
  if (spec.raw !== undefined) return enc(typeof spec.raw === 'function' ? spec.raw(port) : spec.raw);
  const method = spec.method ?? 'GET';
  const version = spec.version ?? 'HTTP/1.1';
  const target = Buffer.isBuffer(spec.target) ? spec.target : Buffer.from(spec.target ?? '/', 'utf8');
  const hs = [];
  const add = (n, v) => hs.push([n, v]);
  if (spec.host !== null) add('Host', spec.host ?? `127.0.0.1:${port}`);
  const given = Array.isArray(spec.headers)
    ? spec.headers
    : Object.entries(spec.headers ?? {}).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]]));
  for (const h of given) add(h[0], h[1]);
  const has = (n) => given.some(([k]) => k.toLowerCase() === n);

  let body = null;
  if (spec.chunks) {
    if (!has('transfer-encoding')) add('Transfer-Encoding', 'chunked');
    const parts = [];
    for (const c of spec.chunks) {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf8');
      parts.push(Buffer.from(`${b.length.toString(16)}${CRLF}`), b, Buffer.from(CRLF));
    }
    parts.push(Buffer.from(`0${CRLF}${CRLF}`));
    body = Buffer.concat(parts);
  } else if (spec.body !== undefined && spec.body !== null) {
    body = Buffer.isBuffer(spec.body) ? spec.body : Buffer.from(spec.body, 'utf8');
    if (spec.contentLength === undefined && !has('content-length')) add('Content-Length', body.length);
  }
  if (spec.contentLength !== undefined && spec.contentLength !== null) add('Content-Length', spec.contentLength);
  if (!spec.keepAlive) add('Connection', 'close');

  const head = [Buffer.from(`${method} `), target, Buffer.from(` ${version}${CRLF}`)];
  for (const [n, v] of hs) head.push(enc(`${n}: `), enc(v), Buffer.from(CRLF));
  head.push(Buffer.from(CRLF));
  if (body) head.push(body);
  return Buffer.concat(head);
}

// ---------------------------------------------------------------------------
// Parsing di UNA risposta in testa al buffer
// ---------------------------------------------------------------------------

/** Ritorna { response, consumed } oppure null se incompleta (con `closed` finisce il body fino alla chiusura). */
export function parseResponse(buf, method, closed) {
  let off = 0;
  for (;;) {
    const sep = buf.indexOf('\r\n\r\n', off);
    if (sep < 0) return null;
    const lines = buf.subarray(off, sep).toString('latin1').split('\r\n');
    const m = /^HTTP\/(1\.[01]) (\d{3})(?: (.*))?$/.exec(lines[0]);
    if (!m) return { response: { status: 0, statusText: lines[0], headers: [], body: buf.subarray(sep + 4), malformed: true }, consumed: buf.length };
    const status = Number(m[2]);
    const headers = lines.slice(1).map((l) => {
      const i = l.indexOf(':');
      return [l.slice(0, i), l.slice(i + 1).trim()];
    });
    const bodyStart = sep + 4;
    if (status >= 100 && status < 200 && status !== 101) {
      off = bodyStart;
      continue;
    }
    const get = (n) => headers.find(([k]) => k.toLowerCase() === n)?.[1];
    const te = get('transfer-encoding');
    const cl = get('content-length');
    let body;
    let end;
    if (method === 'HEAD' || status === 204 || status === 304) {
      body = Buffer.alloc(0);
      end = bodyStart;
    } else if (te && /chunked/i.test(te)) {
      const out = [];
      let p = bodyStart;
      for (;;) {
        const e = buf.indexOf('\r\n', p);
        if (e < 0) return closed ? { response: { status, statusText: m[3] ?? '', headers, body: Buffer.concat(out), truncated: true }, consumed: buf.length } : null;
        const size = parseInt(buf.subarray(p, e).toString('latin1').split(';')[0], 16);
        if (Number.isNaN(size)) return { response: { status, statusText: m[3] ?? '', headers, body: Buffer.concat(out), malformed: true }, consumed: buf.length };
        if (size === 0) {
          const q = e + 2;
          let t = -1;
          if (buf.length >= q + 2) {
            if (buf[q] === 13 && buf[q + 1] === 10) t = q + 2;
            else {
              const k = buf.indexOf('\r\n\r\n', q);
              if (k >= 0) t = k + 4;
            }
          }
          if (t < 0) return closed ? { response: { status, statusText: m[3] ?? '', headers, body: Buffer.concat(out), truncated: true }, consumed: buf.length } : null;
          end = t;
          break;
        }
        if (buf.length < e + 2 + size + 2) return closed ? { response: { status, statusText: m[3] ?? '', headers, body: Buffer.concat(out), truncated: true }, consumed: buf.length } : null;
        out.push(buf.subarray(e + 2, e + 2 + size));
        p = e + 2 + size + 2;
      }
      body = Buffer.concat(out);
    } else if (cl !== undefined) {
      const n = Number(cl);
      if (buf.length < bodyStart + n) {
        if (!closed) return null;
        return { response: { status, statusText: m[3] ?? '', headers, body: buf.subarray(bodyStart), truncated: true }, consumed: buf.length };
      }
      body = buf.subarray(bodyStart, bodyStart + n);
      end = bodyStart + n;
    } else {
      if (!closed) return null;
      body = buf.subarray(bodyStart);
      end = buf.length;
    }
    return { response: { status, statusText: m[3] ?? '', headers, body }, consumed: end };
  }
}

// ---------------------------------------------------------------------------
// Scambio
// ---------------------------------------------------------------------------

/**
 * Manda una o più richieste su UNA connessione (`specs` array) e raccoglie le risposte.
 * Opzioni: pipeline (scrive tutte subito), halfCloseMs (manda FIN dopo N ms se nessuna
 * risposta completa), hardMs (tetto assoluto).
 */
export function exchange(port, specs, { pipeline = false, halfCloseMs = null, hardMs = 8000 } = {}) {
  const list = Array.isArray(specs) ? specs : [specs];
  const payloads = list.map((s) => buildRequest(port, s));
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    sock.setNoDelay(true);
    let buf = Buffer.alloc(0);
    const responses = [];
    let sent = 0;
    let closed = false;
    let done = false;
    let halfTimer = null;
    let writeError = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(hard);
      clearTimeout(halfTimer);
      sock.destroy();
      resolve({ responses, trailing: buf.length, closedByServer: closed, writeError, raw: buf });
    };
    const hard = setTimeout(finish, hardMs);
    const pump = () => {
      for (;;) {
        if (responses.length >= list.length) break;
        const r = parseResponse(buf, list[responses.length].method ?? 'GET', closed);
        if (!r) break;
        r.response.at = Date.now();
        responses.push(r.response);
        buf = buf.subarray(r.consumed);
        if (!pipeline && sent < list.length) sock.write(payloads[sent++]);
      }
      if (responses.length >= list.length) setTimeout(finish, closed ? 0 : 60);
    };
    sock.on('connect', () => {
      if (pipeline) {
        sock.write(Buffer.concat(payloads));
        sent = list.length;
      } else {
        sock.write(payloads[sent++]);
      }
      if (halfCloseMs !== null) halfTimer = setTimeout(() => { try { sock.end(); } catch { /* chiusa */ } }, halfCloseMs);
    });
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      pump();
    });
    const onEnd = () => {
      closed = true;
      pump();
      finish();
    };
    sock.on('end', onEnd);
    sock.on('close', onEnd);
    sock.on('error', (e) => {
      writeError = e.code || e.message;
      onEnd();
    });
  });
}

/** Una richiesta, una connessione: ritorna la risposta o { noResponse }. */
export async function request(port, spec, opts) {
  const r = await exchange(port, spec, opts);
  if (!r.responses.length) {
    return { noResponse: r.writeError ? `errore socket ${r.writeError}` : r.closedByServer ? 'connessione chiusa senza risposta' : 'timeout senza risposta', raw: r.raw, closedByServer: r.closedByServer };
  }
  const resp = r.responses[0];
  resp.closedByServer = r.closedByServer;
  resp.trailing = r.trailing;
  return resp;
}

/** Aspetta che la porta accetti connessioni. */
export async function waitForPort(port, { timeoutMs = 15000, isAlive = () => true } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (!isAlive()) return false;
    const ok = await new Promise((res) => {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); res(true); });
      s.on('error', () => res(false));
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return false;
}

/** Porta libera su 127.0.0.1 (server temporaneo). */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}
