// Matrice HTTP comune ai tre POST: Content-Type, Content-Encoding, framing del corpo,
// limite di dimensione. Il parser JSON e' lo stesso (body-parser) ma i limiti cambiano.
import zlib from 'node:zlib';
import { def, V1, V2E, V2D } from './util.mjs';
import { validSession, eventOfType, diagValid, padTo } from '../lib/payloads.mjs';

const ENDPOINTS = [
  { key: 'v1', path: V1, profile: 'prod', json: () => JSON.stringify(validSession()), limit: 8 * 1024, kb: '8 KB' },
  { key: 'v2-events', path: V2E, profile: 'prod', json: () => JSON.stringify(eventOfType('flash')), limit: 4 * 1024, kb: '4 KB' },
  { key: 'diagnostics', path: V2D, profile: 'diagwide', json: () => JSON.stringify(diagValid(1)), limit: 512 * 1024, kb: '512 KB' },
];

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const u16 = (s, { bom = false, be = false } = {}) => {
  let b = Buffer.from(s, 'utf16le');
  if (be) b = Buffer.from(b).swap16();
  return Buffer.concat([bom ? Buffer.from(be ? [0xfe, 0xff] : [0xff, 0xfe]) : Buffer.alloc(0), b]);
};

export function cases() {
  const out = [];
  const add = (...a) => out.push(def(...a));

  for (const ep of ENDPOINTS) {
    const json = ep.json();
    const body = Buffer.from(json);
    const post = (c, label, { ct = 'application/json', headers = [], payload = body, extra = {}, opts = {} } = {}) => {
      const h = [...(ct === null ? [] : Array.isArray(ct) ? ct.map((v) => ['Content-Type', v]) : [['Content-Type', ct]]), ...headers];
      return c.req(label, { method: 'POST', target: ep.path, headers: h, body: payload, ...extra }, { norm: ep.key === 'diagnostics' ? ['code'] : [], ...opts });
    };

    add(`http/${ep.key}/content-type`, ep.profile, 'Content-Type: maiuscole, spazi, charset, tipi vicini, assente, duplicato', async (c) => {
      const ct = [
        'application/json', 'APPLICATION/JSON', 'Application/Json; Charset=UTF-8', 'application/json; charset=utf-8',
        'application/json;charset=utf-8', 'application/json ; charset=utf-8', 'application/json;  charset=utf-8',
        'application/json; charset="UTF-8"', "application/json; charset='utf-8'", 'application/json; charset=utf8',
        'application/json; charset=UTF-8; boundary=x', 'application/json; charset=utf-8; charset=iso-8859-1', 'application/json; foo=bar',
        'application/json;', 'application/json; charset=iso-8859-1', 'application/json; charset=latin1', 'application/json; charset=us-ascii',
        'application/json; charset=ascii', 'application/json; charset=utf-8x', 'application/json; charset=utf-', 'application/json; charset=UTF-8 ',
        'text/plain', 'text/json', 'application/vnd+json', 'application/problem+json', 'application/ld+json', 'application/json, text/plain',
        'application/json,text/plain', 'text/plain, application/json', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x',
        'application/*', '*/*', 'application/jsonx', 'json', 'application', 'application/', '/json', '', ' ',
      ];
      for (const v of ct) await post(c, `Content-Type: ${JSON.stringify(v)}`, { ct: v });
      await post(c, 'nessun Content-Type (con corpo)', { ct: null });
      await post(c, 'due Content-Type: json poi text/plain', { ct: ['application/json', 'text/plain'] });
      await post(c, 'due Content-Type: text/plain poi json', { ct: ['text/plain', 'application/json'] });
      await post(c, 'nome header minuscolo', { ct: null, headers: [['content-type', 'application/json']] });
      await post(c, 'nome header MAIUSCOLO', { ct: null, headers: [['CONTENT-TYPE', 'application/json']] });
      await post(c, 'Content-Type con tab dopo i due punti', { ct: null, headers: [['Content-Type', '\tapplication/json']] });
    });

    add(`http/${ep.key}/content-type-charset-esotici`, ep.profile, 'charset utf-16/utf-7/utf-32 con corpi in quella codifica (euristiche di iconv-lite)', async (c) => {
      const T = (label, ct, payload) => post(c, label, { ct, payload });
      await T('utf-16le con corpo UTF-16LE senza BOM', 'application/json; charset=utf-16le', u16(json));
      await T('utf-16le con corpo UTF-16LE con BOM', 'application/json; charset=utf-16le', u16(json, { bom: true }));
      await T('utf-16 con BOM LE', 'application/json; charset=utf-16', u16(json, { bom: true }));
      await T('utf-16 con BOM BE', 'application/json; charset=utf-16', u16(json, { bom: true, be: true }));
      await T('utf-16 senza BOM, corpo LE (euristica)', 'application/json; charset=utf-16', u16(json));
      await T('utf-16 senza BOM, corpo BE', 'application/json; charset=utf-16', u16(json, { be: true }));
      await T('utf-16be con corpo BE', 'application/json; charset=utf-16be', u16(json, { be: true }));
      await T('utf-16le dichiarato ma corpo ASCII', 'application/json; charset=utf-16le', body);
      await T('utf-8 dichiarato ma corpo UTF-16LE', 'application/json; charset=utf-8', u16(json));
      await T('utf-7 con corpo ASCII', 'application/json; charset=utf-7', body);
      await T('utf-7 con corpo che contiene +', 'application/json; charset=utf-7', Buffer.from(json.replace(/^\{/, '{"x":"+AGE-",')));
      await T('utf-32 con corpo ASCII', 'application/json; charset=utf-32', body);
      await T('utf-32le con corpo UTF-32LE', 'application/json; charset=utf-32le', Buffer.concat([...json].map((ch) => { const b = Buffer.alloc(4); b.writeUInt32LE(ch.codePointAt(0)); return b; })));
      await T('utf-8 con BOM davanti al corpo', 'application/json; charset=utf-8', Buffer.concat([BOM, body]));
      await T('charset=UTF-16LE maiuscolo', 'application/json; charset=UTF-16LE', u16(json));
      await T('charset senza valore', 'application/json; charset', body);
      await T('charset= vuoto', 'application/json; charset=', body);
      await T('charset="" vuoto fra virgolette', 'application/json; charset=""', body);
    }, { severity: 'bassa' });

    add(`http/${ep.key}/content-encoding`, ep.profile, 'Content-Encoding: gzip/deflate validi, corrotti, troncati, non supportati', async (c) => {
      const gz = zlib.gzipSync(body);
      const T = (label, enc, payload, headers = []) => post(c, label, { payload, headers: [...(enc === null ? [] : [['Content-Encoding', enc]]), ...headers] });
      await T('gzip valido', 'gzip', gz);
      await T('GZIP maiuscolo', 'GZIP', gz);
      await T('Gzip misto', 'Gzip', gz);
      await T('deflate (zlib) valido', 'deflate', zlib.deflateSync(body));
      await T('identity con corpo in chiaro', 'identity', body);
      await T('IDENTITY maiuscolo', 'IDENTITY', body);
      await T('x-unsupported', 'x-unsupported', body);
      await T('Content-Encoding vuoto', '', body);
      await T('gzip dichiarato ma corpo non compresso', 'gzip', body);
      await T('gzip corrotto (byte centrale)', 'gzip', Buffer.concat([gz.subarray(0, 15), Buffer.from([gz[15] ^ 0xff]), gz.subarray(16)]));
      await T('gzip troncato (senza gli ultimi 8 byte)', 'gzip', gz.subarray(0, gz.length - 8));
      await T('gzip troncato a meta\'', 'gzip', gz.subarray(0, Math.floor(gz.length / 2)));
      await T('gzip con CRC sbagliato', 'gzip', Buffer.concat([gz.subarray(0, gz.length - 8), Buffer.from([0, 0, 0, 0]), gz.subarray(gz.length - 4)]));
      await T('gzip con intestazione soltanto', 'gzip', gz.subarray(0, 10));
      await T('gzip di corpo vuoto (gzip valido di "")', 'gzip', zlib.gzipSync(Buffer.alloc(0)));
      await T('gzip di JSON malformato', 'gzip', zlib.gzipSync('{'));
      await T('gzip di soli spazi', 'gzip', zlib.gzipSync('   '));
      await T('gzip con Content-Length 0', 'gzip', Buffer.alloc(0));
      await T('deflate raw (senza intestazione zlib)', 'deflate', zlib.deflateRawSync(body));
      await T('deflate corrotto', 'deflate', Buffer.from([0x78, 0x9c, 0xff, 0xff, 0xff]));
      await T('gzip dichiarato, corpo = deflate', 'gzip', zlib.deflateSync(body));
      await T('deflate dichiarato, corpo = gzip', 'deflate', gz);
      // limite sul corpo decompresso, non su quello compresso
      const big = Buffer.from(padTo(json, ep.limit + 1));
      const exact = Buffer.from(padTo(json, ep.limit));
      await T(`gzip: decompresso esattamente ${ep.limit} byte (limite incluso)`, 'gzip', zlib.gzipSync(exact));
      await T(`gzip: decompresso ${ep.limit + 1} byte`, 'gzip', zlib.gzipSync(big));
      await T('gzip bomba: 20 MB di spazi in poche centinaia di byte', 'gzip', zlib.gzipSync(Buffer.from(padTo(json, 20 * 1024 * 1024))));
      await T('deflate bomba', 'deflate', zlib.deflateSync(Buffer.from(padTo(json, ep.limit * 4))));
    });

    add(`http/${ep.key}/content-encoding-esotici`, ep.profile, 'Content-Encoding: br, zstd, liste, duplicati, dati in coda al gzip', async (c) => {
      const gz = zlib.gzipSync(body);
      const T = (label, enc, payload, headers = []) => post(c, label, { payload, headers: [...(enc === null ? [] : [['Content-Encoding', enc]]), ...headers] });
      await T('br valido', 'br', zlib.brotliCompressSync(body));
      await T('br con corpo non compresso', 'br', body);
      await T('zstd con spazzatura', 'zstd', Buffer.from([1, 2, 3, 4]));
      await T('x-gzip valido', 'x-gzip', gz);
      await T('compress', 'compress', body);
      await T('gzip, identity (due codifiche)', 'gzip, identity', gz);
      await T('identity, gzip', 'identity, gzip', gz);
      await T('gzip, gzip con doppia compressione', 'gzip, gzip', zlib.gzipSync(gz));
      await T('gzip,deflate senza spazio', 'gzip,deflate', zlib.deflateSync(gz));
      await T('due header Content-Encoding gzip', null, gz, [['Content-Encoding', 'gzip'], ['Content-Encoding', 'gzip']]);
      await T('gzip con 4 byte di spazzatura in coda', 'gzip', Buffer.concat([gz, Buffer.from([1, 2, 3, 4])]));
      await T('gzip con una riga di testo in coda', 'gzip', Buffer.concat([gz, Buffer.from('garbage\n')]));
      await T('gzip con zeri in coda', 'gzip', Buffer.concat([gz, Buffer.alloc(16)]));
      await T('due membri gzip concatenati', 'gzip', Buffer.concat([zlib.gzipSync(Buffer.from('')), gz]));
      await T('due membri gzip: JSON spezzato fra i membri', 'gzip', Buffer.concat([zlib.gzipSync(body.subarray(0, 10)), zlib.gzipSync(body.subarray(10))]));
      await T('deflate con spazzatura in coda', 'deflate', Buffer.concat([zlib.deflateSync(body), Buffer.from('xx')]));
      await T('gzip con Content-Encoding "gzip " (spazio)', 'gzip ', gz);
      await T('gzip con Content-Encoding "  gzip"', '  gzip', gz);
    }, { severity: 'bassa' });

    add(`http/${ep.key}/framing`, ep.profile, 'corpo: spazi, BOM, vuoto, senza Content-Length, chunked, query string, metodi', async (c) => {
      const T = (label, spec, opts = {}) => c.req(label, { method: 'POST', target: ep.path, headers: [['Content-Type', 'application/json']], body, ...spec }, { norm: ep.key === 'diagnostics' ? ['code'] : [], ...opts });
      await T('corpo normale', {});
      await T('spazi, newline e tab attorno', { body: `  \r\n\t${json}\n\n  ` });
      await T('BOM UTF-8 davanti', { body: Buffer.concat([BOM, body]) });
      await T('Content-Length: 0, corpo vuoto', { body: '' });
      await T('solo spazi', { body: '   ' });
      await T('nessun Content-Length ne\' Transfer-Encoding (poi si chiude)', { contentLength: null });
      await T('chunked: un chunk', { body: undefined, chunks: [body] });
      await T('chunked: due chunk', { body: undefined, chunks: [body.subarray(0, 7), body.subarray(7)] });
      await T('chunked: un byte per chunk', { body: undefined, chunks: [...body].slice(0, 60).map((b) => Buffer.from([b])).concat([body.subarray(60)]) });
      await T('chunked: nessun chunk (solo 0)', { body: undefined, chunks: [] });
      await T('Transfer-Encoding: Chunked maiuscolo', { body: undefined, chunks: [body], headers: [['Content-Type', 'application/json'], ['Transfer-Encoding', 'Chunked']] });
      await T('query string ?x=1 sul percorso', { target: `${ep.path}?x=1&y=%zz` });
      await T('slash finale', { target: `${ep.path}/` });
      await T('percorso in maiuscolo', { target: ep.path.toUpperCase() });
      await T('percorso con %2F invece di /', { target: ep.path.replace('/v', '%2Fv') });
      await T('percorso con lettera codificata %61', { target: ep.path.replace('/api', '/%61pi') });
      await T('doppio slash iniziale', { target: `/${ep.path}` });
      await T('doppio slash interno', { target: ep.path.replace('/calib', '//calib') });
      await T('segmento puntato /./', { target: ep.path.replace('/calib', '/./calib') });
      await T('segmento ../', { target: ep.path.replace('/calib', '/x/../calib') });
      await T('punto e virgola ;x=1', { target: `${ep.path};x=1` });
      await T('sottopercorso /x (corpo valido)', { target: `${ep.path}/x` });
      await T(`sottopercorso /x con corpo ${ep.limit + 1} byte`, { target: `${ep.path}/x`, body: padTo(json, ep.limit + 1) });
      await T('PUT con corpo valido', { method: 'PUT' });
      await T('PATCH con corpo valido', { method: 'PATCH' });
      await T('DELETE con corpo valido', { method: 'DELETE' });
      await T(`PUT con corpo ${ep.limit + 1} byte`, { method: 'PUT', body: padTo(json, ep.limit + 1) });
      await T('GET con corpo valido', { method: 'GET' });
      await T('HEAD', { method: 'HEAD', body: undefined });
      await T('OPTIONS', { method: 'OPTIONS', body: undefined });
      await T('OPTIONS con Origin consentito e corpo', { method: 'OPTIONS', origin: 'https://martino-vigiani.github.io' });
    });

    add(`http/${ep.key}/framing-parser`, ep.profile, 'framing anomalo gestito dal parser HTTP di Node (llhttp): Content-Length strani, chunk invalidi, HTTP/1.0', async (c) => {
      const T = (label, spec, opts = {}) => c.req(label, { method: 'POST', target: ep.path, headers: [['Content-Type', 'application/json']], body, ...spec }, { norm: ep.key === 'diagnostics' ? ['code'] : [], ...opts });
      const len = body.length;
      await T('Content-Length piu\' grande del corpo (si chiude dopo 300 ms)', { contentLength: len + 10 }, { halfCloseMs: 300 });
      await T('Content-Length piu\' piccolo del corpo (corpo troncato)', { contentLength: len - 5 });
      await T('Content-Length piu\' piccolo di 1 byte', { contentLength: len - 1 });
      await T('Content-Length: abc', { contentLength: 'abc' });
      await T('Content-Length: -5', { contentLength: '-5' });
      await T('Content-Length: +5', { contentLength: `+${len}` });
      await T('Content-Length con zero iniziale', { contentLength: `0${len}` });
      await T('Content-Length con spazi attorno', { contentLength: ` ${len} ` });
      await T('Content-Length: 1e3', { contentLength: '1e3' });
      await T('Content-Length enorme (2^64)', { contentLength: '18446744073709551616' });
      await T('Content-Length doppio e uguale', { contentLength: undefined, headers: [['Content-Type', 'application/json'], ['Content-Length', len], ['Content-Length', len]] });
      await T('Content-Length doppio e diverso', { headers: [['Content-Type', 'application/json'], ['Content-Length', len], ['Content-Length', len + 1]] });
      await T('Content-Length "n, n"', { contentLength: `${len}, ${len}` });
      await T('Content-Length e Transfer-Encoding insieme', { body: undefined, chunks: [body], headers: [['Content-Type', 'application/json'], ['Content-Length', len]] });
      await T('chunk con dimensione non valida', { raw: (p) => Buffer.concat([Buffer.from(`POST ${ep.path} HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\nX-Forwarded-For: 10.200.0.1\r\n\r\nzz\r\n`), body, Buffer.from('\r\n0\r\n\r\n')]) });
      await T('chunk con estensione ;ext=1', { raw: (p) => Buffer.concat([Buffer.from(`POST ${ep.path} HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\nX-Forwarded-For: 10.200.0.2\r\n\r\n${len.toString(16)};ext=1\r\n`), body, Buffer.from('\r\n0\r\n\r\n')]) });
      await T('chunked con trailer', { raw: (p) => Buffer.concat([Buffer.from(`POST ${ep.path} HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\nX-Forwarded-For: 10.200.0.3\r\n\r\n${len.toString(16)}\r\n`), body, Buffer.from('\r\n0\r\nX-Trailer: 1\r\n\r\n')]) });
      await T('chunked senza chunk finale (si chiude dopo 300 ms)', { raw: (p) => Buffer.concat([Buffer.from(`POST ${ep.path} HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\nX-Forwarded-For: 10.200.0.4\r\n\r\n${len.toString(16)}\r\n`), body, Buffer.from('\r\n')]) }, { halfCloseMs: 300 });
      await T('Transfer-Encoding: identity', { headers: [['Content-Type', 'application/json'], ['Transfer-Encoding', 'identity']] });
      await T('Transfer-Encoding: gzip, chunked', { body: undefined, chunks: [body], headers: [['Content-Type', 'application/json'], ['Transfer-Encoding', 'gzip, chunked']] });
      await T('Expect: 100-continue', { headers: [['Content-Type', 'application/json'], ['Expect', '100-continue']] });
      await T('HTTP/1.0 con Content-Length', { version: 'HTTP/1.0' });
      await T('HTTP/1.1 senza Host', { host: null });
      await T('Host vuoto', { host: '' });
      await T('due Host', { headers: [['Content-Type', 'application/json'], ['Host', 'a.test'], ['Host', 'b.test']] });
      await T('metodo sconosciuto FOO', { method: 'FOO' });
      await T('metodo minuscolo post', { method: 'post' });
      await T('metodo PROPFIND', { method: 'PROPFIND' });
      await T('metodo TRACE', { method: 'TRACE' });
      await T('target in forma assoluta http://host/...', { target: `http://localhost${ep.path}` });
      await T('header con spazio prima dei due punti', { raw: (p) => Buffer.concat([Buffer.from(`POST ${ep.path} HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nContent-Type : application/json\r\nContent-Length: ${len}\r\nConnection: close\r\nX-Forwarded-For: 10.200.0.5\r\n\r\n`), body]) });
      await T('riga di richiesta con LF soltanto', { raw: (p) => Buffer.concat([Buffer.from(`POST ${ep.path} HTTP/1.1\nHost: 127.0.0.1:${p}\nContent-Type: application/json\nContent-Length: ${len}\nConnection: close\nX-Forwarded-For: 10.200.0.6\n\n`), body]) });
      await T('header molto lungo (20 KB)', { headers: [['Content-Type', 'application/json'], ['X-Long', 'a'.repeat(20000)]] });
      await T('URL molto lungo (20 KB)', { target: `${ep.path}?${'a'.repeat(20000)}` });
      await T('100 header', { headers: [['Content-Type', 'application/json'], ...Array.from({ length: 100 }, (_, i) => [`X-H${i}`, 'v'])] });
      await T('2000 header (oltre il massimo di Node)', { headers: [['Content-Type', 'application/json'], ...Array.from({ length: 2000 }, (_, i) => [`X-H${i}`, 'v'])] });
    }, { severity: 'bassa' });

    add(`http/${ep.key}/limite-dimensione`, ep.profile, `limite ${ep.kb}: ${ep.limit} passa, ${ep.limit + 1} no (Content-Length, chunked, gzip)`, async (c) => {
      const ok = padTo(json, ep.limit);
      const over = padTo(json, ep.limit + 1);
      const T = (label, spec) => c.req(label, { method: 'POST', target: ep.path, headers: [['Content-Type', 'application/json']], ...spec }, { norm: ep.key === 'diagnostics' ? ['code'] : [] });
      await T(`${ep.limit} byte`, { body: ok });
      await T(`${ep.limit + 1} byte`, { body: over });
      await T(`${ep.limit - 1} byte`, { body: padTo(json, ep.limit - 1) });
      await T(`${ep.limit} byte, chunked`, { chunks: [Buffer.from(ok).subarray(0, 3000), Buffer.from(ok).subarray(3000)] });
      await T(`${ep.limit + 1} byte, chunked`, { chunks: [Buffer.from(over).subarray(0, 3000), Buffer.from(over).subarray(3000)] });
      await T(`${ep.limit + 1} byte malformati (JSON rotto)`, { body: `{${'x'.repeat(ep.limit)}` });
      await T(`corpo di ${ep.limit * 2} byte non JSON`, { body: 'x'.repeat(ep.limit * 2) });
    });
  }
  return out;
}
