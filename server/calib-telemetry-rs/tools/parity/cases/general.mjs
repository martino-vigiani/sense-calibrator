// Health, 404, OPTIONS, metodi, CORS, percorsi, keep-alive, /__test/throw-500, errori del filesystem.
import zlib from 'node:zlib';
import { def, V1, V2E, V2D, HEALTH } from './util.mjs';
import { validSession, eventValid, diagValid, padTo } from '../lib/payloads.mjs';

const j = JSON.stringify;
const ORIGINS = ['https://martino-vigiani.github.io', 'http://localhost:8741', 'http://127.0.0.1:8741'];
const bytes = (...parts) => Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p, 'latin1'))));

export function cases() {
  const out = [];
  const add = (...a) => out.push(def(...a));

  add('general/health-pubblico', 'prod', 'GET/HEAD/POST/OPTIONS e varianti di percorso su /api/calib/health', async (c) => {
    await c.get('GET', HEALTH);
    await c.req('HEAD', { method: 'HEAD', target: HEALTH });
    await c.req('POST', { method: 'POST', target: HEALTH, headers: [['Content-Type', 'application/json']], body: '{}' });
    await c.req('PUT', { method: 'PUT', target: HEALTH });
    await c.req('DELETE', { method: 'DELETE', target: HEALTH });
    await c.req('OPTIONS', { method: 'OPTIONS', target: HEALTH });
    await c.req('OPTIONS con Origin consentito', { method: 'OPTIONS', target: HEALTH, origin: ORIGINS[0] });
    await c.get('slash finale', `${HEALTH}/`);
    await c.get('maiuscolo', HEALTH.toUpperCase());
    await c.get('query string', `${HEALTH}?x=1`);
    await c.get('sottopercorso', `${HEALTH}/x`);
    await c.get('doppio slash', '/api/calib//health');
    await c.get('percent-encoding della h', '/api/calib/%68ealth');
    await c.get('forma assoluta http://host/...', `http://localhost${HEALTH}`);
    await c.get('forma assoluta con query e fragment', `http://localhost${HEALTH}?a=1`);
    await c.get('GET con Origin consentito: niente CORS sull\'health', HEALTH, { origin: ORIGINS[0] });
    await c.get('Accept-Encoding gzip: nessuna compressione', HEALTH, { headers: [['Accept-Encoding', 'gzip, br']] });
    await c.get('Range', HEALTH, { headers: [['Range', 'bytes=0-3']] });
  });

  add('general/health-etag', 'prod', 'ETag e richieste condizionali su /api/calib/health (304)', async (c) => {
    const first = await c.get('GET: ETag', HEALTH);
    const etag = first.get('etag');
    c.note('etag presente', { etag });
    await c.get('If-None-Match corretto: 304', HEALTH, { headers: [['If-None-Match', etag]] });
    await c.get('If-None-Match con forma forte: 304 (confronto debole)', HEALTH, { headers: [['If-None-Match', etag.replace(/^W\//, '')]] });
    await c.get('If-None-Match diverso: 200', HEALTH, { headers: [['If-None-Match', '"zzz"']] });
    await c.get('If-None-Match: * -> 304', HEALTH, { headers: [['If-None-Match', '*']] });
    await c.get('If-None-Match con lista che lo contiene', HEALTH, { headers: [['If-None-Match', `"a", ${etag}, "b"`]] });
    await c.get('If-None-Match con spazi attorno', HEALTH, { headers: [['If-None-Match', `  ${etag}  `]] });
    await c.get('If-None-Match vuoto', HEALTH, { headers: [['If-None-Match', '']] });
    await c.get('If-Modified-Since futuro (nessun Last-Modified)', HEALTH, { headers: [['If-Modified-Since', 'Wed, 01 Jan 2200 00:00:00 GMT']] });
    await c.get('Cache-Control: no-cache + ETag corretto: 200', HEALTH, { headers: [['If-None-Match', etag], ['Cache-Control', 'no-cache']] });
    await c.req('HEAD con ETag corretto: 304', { method: 'HEAD', target: HEALTH, headers: [['If-None-Match', etag]] });
    await c.req('POST con ETag corretto: 404 problem', { method: 'POST', target: HEALTH, headers: [['If-None-Match', etag]] });
    await c.get('If-Match corretto', HEALTH, { headers: [['If-Match', etag]] });
    await c.get('If-Match diverso (ignorato da Express: 200)', HEALTH, { headers: [['If-Match', '"zzz"']] });
  });

  add('general/health-locale', 'prod', '/health: uptime, righe di sessioni ed eventi, report diagnostici (dopo scritture reali)', async (c) => {
    const health = (label) => c.get(label, '/health', {}, { norm: ['uptime'] });
    await health('a freddo');
    await c.post('v1', V1, validSession());
    await c.post('v1 bis', V1, validSession({ unstableEvents: 1 }));
    await c.post('v2', V2E, eventValid('flash ok'));
    await health('dopo 2 sessioni e 1 evento');
    await c.post('report', V2D, diagValid(1), { norm: ['code'] });
    await health('dopo un report');
    await c.req('HEAD /health', { method: 'HEAD', target: '/health' });
    await c.get('/health/ slash finale', '/health/', {}, { norm: ['uptime'] });
    await c.get('/HEALTH maiuscolo', '/HEALTH', {}, { norm: ['uptime'] });
    await c.get('/health?x=1', '/health?x=1', {}, { norm: ['uptime'] });
    await c.get('/health con Accept-Encoding', '/health', { headers: [['Accept-Encoding', 'gzip']] }, { norm: ['uptime'] });
    await c.req('OPTIONS /health: Allow e corpo "GET,HEAD"', { method: 'OPTIONS', target: '/health' });
    await c.req('OPTIONS /health con Origin', { method: 'OPTIONS', target: '/health', origin: ORIGINS[0] });
    await c.req('POST /health: 404 HTML', { method: 'POST', target: '/health' });
    await c.req('PUT /health', { method: 'PUT', target: '/health' });
    await c.req('DELETE /health', { method: 'DELETE', target: '/health' });
  });

  add('general/health-conteggio-righe', 'prod', 'countLines: righe di soli spazi, BOM, NBSP, CRLF, senza newline finale, byte non UTF-8, file vuoto', async (c) => {
    const health = (label, content) => {
      c.sb.write('sessions', content);
      return c.get(label, '/health', {}, { norm: ['uptime'] });
    };
    await health('file vuoto', '');
    await health('solo newline', '\n\n\n');
    await health('solo spazi e tab', '   \n\t\t\n \n');
    await health('due righe con newline finale', '{"a":1}\n{"b":2}\n');
    await health('due righe senza newline finale', '{"a":1}\n{"b":2}');
    await health('righe vuote in mezzo', '{"a":1}\n\n\n{"b":2}\n');
    await health('CRLF', '{"a":1}\r\n{"b":2}\r\n');
    await health('solo CR (nessun \\n: una riga)', '{"a":1}\r{"b":2}\r');
    await health('riga con solo BOM (U+FEFF e\' whitespace per trim di JS)', '﻿\n{"a":1}\n');
    await health('riga con solo NBSP (U+00A0)', ' \n{"a":1}\n');
    await health('riga con solo U+2028', ' \n{"a":1}\n');
    await health('riga con solo U+3000 (spazio ideografico)', '　\n{"a":1}\n');
    await health('riga con solo U+200B (zero width space: non e\' whitespace)', '​\n{"a":1}\n');
    await health('riga con solo U+0085 (NEL)', '\u0085\n{"a":1}\n');
    await health('riga con solo U+180E (non whitespace da ES2016)', '᠎\n{"a":1}\n');
    await health('riga con solo vertical tab e form feed', '\u000b\u000c\n{"a":1}\n');
    await health('riga di testo qualsiasi (non JSON) conta', 'non json\n');
    await health('un solo carattere "x"', 'x');
    await health('NUL su una riga', '\u0000\n');
    c.sb.write('sessions', bytes('{"a":1}\n', Buffer.from([0xff, 0xfe, 0x0a]), '{"b":2}\n'));
    await c.get('byte non UTF-8 su una riga (U+FFFD: conta)', '/health', {}, { norm: ['uptime'] });
    c.sb.write('sessions', bytes(Buffer.from([0xef, 0xbb, 0xbf]), '{"a":1}\n'));
    await c.get('BOM UTF-8 a inizio file seguito da JSON (la riga conta)', '/health', {}, { norm: ['uptime'] });
    c.sb.write('sessions', `${'{"a":1}\n'.repeat(20000)}`);
    await c.get('20000 righe', '/health', {}, { norm: ['uptime'] });
    c.sb.write('events', '{"x":1}\n \n{"y":2}\n');
    await c.get('anche events-v2.jsonl', '/health', {}, { norm: ['uptime'] });
  });

  add('general/404-api', 'prod', 'sotto /api/calib: problem JSON 404 con il percorso originale (query con caratteri da escapare, byte non ASCII, %zz)', async (c) => {
    const rows = [
      ['/api/calib', '/api/calib'], ['/api/calib/', '/api/calib/'], ['/api/calib/x', '/api/calib/x'],
      ['query con <b>"c', '/api/calib/x?a=<b>"c'], ['query con & e apici', "/api/calib/x?a=1&b='2'&c=\\3"],
      ['%zz nel percorso', '/api/calib/%zz'], ['%00 nel percorso', '/api/calib/%00'], ['%0d%0a nel percorso', '/api/calib/a%0d%0ab'],
      ['percent-encoding valido (a%20b)', '/api/calib/a%20b'], ['sottocartelle', '/api/calib/a/b/c/d'], ['punto e virgola', '/api/calib/x;y=1'],
      ['v1 senza sessions', '/api/calib/v1'], ['v1/', '/api/calib/v1/'], ['v2/events2', '/api/calib/v2/events2'], ['v3', '/api/calib/v3/events'],
      ['OpenAPI chiesto al posto sbagliato', '/api/calib/openapi.json'], ['health2', '/api/calib/health2'],
      ['maiuscole', '/API/CALIB/X'], ['percorso lungo 5000', `/api/calib/${'a'.repeat(5000)}`],
      ['backslash', '/api/calib/a\\b'], ['virgolette doppie nel percorso', '/api/calib/a"b'], ['apice nel percorso', "/api/calib/a'b"],
      ['<script> nel percorso', '/api/calib/<script>alert(1)</script>'], ['fragment # grezzo', '/api/calib/x#frag'],
      ['unicode (UTF-8 grezzo): /api/calib/caffè', '/api/calib/caffè'], ['emoji grezza', '/api/calib/😀'],
      ['unicode percent-encoded', '/api/calib/caff%C3%A8'], ['byte non UTF-8 grezzo \\xff', Buffer.concat([Buffer.from('/api/calib/a'), Buffer.from([0xff]), Buffer.from('b')])],
      ['%ff percent-encoded', '/api/calib/a%ffb'], ['query con unicode grezzo', '/api/calib/x?q=è'],
      ['doppio slash dopo calib', '/api/calib//x'], ['slash iniziale doppio', '//api/calib/x'], ['punto-punto', '/api/calib/../calib/x'],
    ];
    for (const [label, t] of rows) await c.get(`GET ${label}`, t);
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']) await c.req(`${m} /api/calib/x`, { method: m, target: '/api/calib/x' });
    await c.get('/api/calibration (non e\' un sottopercorso): 404 HTML', '/api/calibration');
    await c.get('/api/calib.json: 404 HTML', '/api/calib.json');
    await c.get('/api/calibx: 404 HTML', '/api/calibx');
    await c.get('/api/CALIB: sottopercorso senza distinzione di maiuscole', '/api/CALIB');
  });

  add('general/404-html', 'prod', 'fuori da /api/calib: 404 HTML "Cannot GET /x" (encodeurl + escapeHtml); CSP e nosniff', async (c) => {
    const rows = [
      ['/', '/'], ['/x', '/x'], ['/a%20b', '/a%20b'], ['/<script>alert(1)</script>', '/<script>alert(1)</script>'], ['/%zz', '/%zz'],
      ['/caffè grezzo UTF-8', '/caffè'], ['/😀 grezzo', '/😀'], ['byte \\xff grezzo', Buffer.concat([Buffer.from('/a'), Buffer.from([0xff]), Buffer.from('b')])],
      ['byte \\xc3\\xa8 grezzi (e con accento)', Buffer.concat([Buffer.from('/'), Buffer.from([0xc3, 0xa8])])],
      ["apici e &", "/a'b\"c&d"], ['backslash', '/a\\b'], ['query ignorata nel messaggio', '/x?q=<b>'], ['%3Cb%3E percent-encoded', '/%3Cb%3E'],
      ['doppio slash', '//x'], ['segmenti puntati', '/x/../y'], ['percorso 5000 caratteri', `/${'a'.repeat(5000)}`], ['%00', '/%00'], ['%0d%0a', '/a%0d%0ab'],
      ['spazio codificato +', '/a+b'], ['punto e virgola', '/a;b'], ['tilde e simboli permessi', "/~!$()*,=:@"], ['parentesi quadre', '/a[b]'],
      ['pipe e graffe', '/a|b{c}'], ['accento circonflesso e backtick', '/a^b`c'],
      ['UTF-8 percent-encoded (caff%C3%A8)', '/caff%C3%A8'], ['emoji percent-encoded', '/%F0%9F%98%80'], ['byte non UTF-8 percent-encoded', '/a%ffb'],
      ['percent senza cifre (100%)', '/100%'], ['percent con una cifra (%4)', '/a%4'], ['percent minuscolo (%3c)', '/a%3cb'], ['%25 gia\' codificato', '/a%25b'],
      ['barra codificata %2F', '/a%2Fb'], ['punto codificato %2e%2e', '/%2e%2e/x'], ['%5C backslash codificato', '/a%5Cb'], ['&amp; gia\' nel percorso', '/a&amp;b'],
      ['maggiore/minore letterali nel percorso', '/a<b>c'], ['percorso con #', '/a#b'], ['percorso con tab codificato', '/a%09b'],
    ];
    for (const [label, t] of rows) await c.get(`GET ${label}`, t);
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']) await c.req(`${m} /x`, { method: m, target: '/x' });
    await c.req('POST /x con corpo JSON valido', { method: 'POST', target: '/x', headers: [['Content-Type', 'application/json']], body: '{}' });
    await c.req('POST /x con JSON malformato: 400 prima del 404', { method: 'POST', target: '/x', headers: [['Content-Type', 'application/json']], body: '{' });
    await c.req('POST /x con Content-Type text/plain: corpo ignorato, 404 HTML', { method: 'POST', target: '/x', headers: [['Content-Type', 'text/plain']], body: 'ciao' });
    await c.req('POST /x con corpo gzip valido', { method: 'POST', target: '/x', headers: [['Content-Type', 'application/json'], ['Content-Encoding', 'gzip']], body: zlib.gzipSync('{"a":1}') });
    await c.get('/robots.txt', '/robots.txt');
    await c.get('/favicon.ico', '/favicon.ico');
    await c.get('/openapi.json', '/openapi.json');
    await c.get('/__test/throw-500 (route di test assente in produzione)', '/__test/throw-500');
    await c.req('POST /__test/throw-500 in produzione: 404 HTML', { method: 'POST', target: '/__test/throw-500', headers: [['Content-Type', 'application/json']], body: '{"injected":"x"}' });
    await c.get('/health2', '/health2');
    await c.get('/api', '/api');
    await c.get('/api/', '/api/');
    await c.get('/api/v1/sessions', '/api/v1/sessions');
  });

  add('general/options-e-metodi', 'prod', 'OPTIONS e tutti i metodi su tutti gli endpoint (senza corpo)', async (c) => {
    const targets = [HEALTH, '/health', V1, V2E, V2D, '/api/calib/x', '/x', '/'];
    const methods = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];
    for (const t of targets) for (const m of methods) await c.req(`${m} ${t}`, { method: m, target: t });
    await c.req('OPTIONS * HTTP/1.1', { method: 'OPTIONS', target: '*' });
    await c.req('OPTIONS con preflight completo su v1', { method: 'OPTIONS', target: V1, origin: ORIGINS[0], headers: [['Access-Control-Request-Method', 'POST'], ['Access-Control-Request-Headers', 'content-type,x-custom']] });
    await c.req('OPTIONS preflight da origine non consentita', { method: 'OPTIONS', target: V1, origin: 'https://evil.example', headers: [['Access-Control-Request-Method', 'POST']] });
    await c.req('OPTIONS su sottopercorso v1', { method: 'OPTIONS', target: `${V1}/x`, origin: ORIGINS[1] });
    await c.req('OPTIONS su /api/calib/v1 nudo', { method: 'OPTIONS', target: '/api/calib/v1', origin: ORIGINS[2] });
    await c.req('OPTIONS su /api/calib/v2 maiuscolo', { method: 'OPTIONS', target: '/API/CALIB/V2/EVENTS', origin: ORIGINS[0] });
  });

  add('general/cors', 'prod', 'CORS: origini consentite, non consentite, duplicate, quasi uguali; su 2xx e su ogni errore', async (c) => {
    const origins = [
      ...ORIGINS, 'https://evil.example', 'null', '', 'https://martino-vigiani.github.io/', 'HTTPS://MARTINO-VIGIANI.GITHUB.IO', 'https://martino-vigiani.github.io:443',
      'http://martino-vigiani.github.io', 'http://localhost:8742', 'http://localhost', 'http://127.0.0.1:8741/', 'https://martino-vigiani.github.io.evil.example', ' https://martino-vigiani.github.io',
    ];
    for (const o of origins) {
      await c.post(`POST v1 valido, Origin ${j(o)}`, V1, validSession(), { headers: [['Content-Type', 'application/json'], ['Origin', o]] });
      await c.req(`OPTIONS v2 events, Origin ${j(o)}`, { method: 'OPTIONS', target: V2E, headers: [['Origin', o]] });
    }
    const H = [['Content-Type', 'application/json']];
    await c.post('due header Origin consentiti', V1, validSession(), { headers: [...H, ['Origin', ORIGINS[0]], ['Origin', ORIGINS[1]]] });
    await c.post('due header Origin: stesso valore due volte', V1, validSession(), { headers: [...H, ['Origin', ORIGINS[0]], ['Origin', ORIGINS[0]]] });
    await c.post('Origin consentita + non consentita', V1, validSession(), { headers: [...H, ['Origin', ORIGINS[0]], ['Origin', 'https://evil.example']] });
    await c.post('header "origin" minuscolo', V1, validSession(), { headers: [['Content-Type', 'application/json'], ['origin', ORIGINS[0]]] });
    for (const [label, target, body, extra] of [
      ['400 validazione', V1, '{}'], ['400 JSON', V1, '{'], ['413', V1, padTo('{}', 9000)], ['415', V1, '{}', { headers: [['Content-Type', 'text/plain']] }],
      ['404 sottopercorso', `${V1}/x`, '{}'], ['v2 400', V2E, '{}'], ['v2 413', V2E, padTo('{}', 5000)], ['diag 400', V2D, '{}'], ['diag 415', V2D, '{}', { headers: [['Content-Type', 'text/plain']] }],
    ]) {
      const h = extra?.headers ?? H;
      await c.post(`${label} con Origin consentita`, target, body, { headers: [...h, ['Origin', ORIGINS[2]]] });
    }
    const ip = c.freshIp();
    for (let i = 0; i < 11; i++) await c.post(`429 con Origin (richiesta ${i + 1})`, V1, validSession(), { ip, headers: [...H, ['Origin', ORIGINS[0]]] });
    await c.get('GET 404 sotto v1 con Origin', `${V1}/x`, { origin: ORIGINS[0] });
    await c.get('GET 404 sotto /api/calib/x con Origin: nessun CORS', '/api/calib/x', { origin: ORIGINS[0] });
    await c.get('GET /x con Origin: nessun CORS', '/x', { origin: ORIGINS[0] });
  });

  add('general/keep-alive', 'prod', 'piu\' richieste sulla stessa connessione, pipelining, HTTP/1.0', async (c) => {
    await c.seq('3 richieste in sequenza sulla stessa connessione', [
      { method: 'GET', target: HEALTH },
      { method: 'POST', target: V1, headers: [['Content-Type', 'application/json']], body: j(validSession()) },
      { method: 'GET', target: '/x' },
    ]);
    await c.seq('3 richieste in pipeline', [
      { method: 'GET', target: HEALTH },
      { method: 'GET', target: '/health' },
      { method: 'HEAD', target: HEALTH },
    ], { pipeline: true });
    await c.seq('errore 400 seguito da una richiesta sulla stessa connessione', [
      { method: 'POST', target: V1, headers: [['Content-Type', 'application/json']], body: '{' },
      { method: 'GET', target: HEALTH },
    ]);
    await c.seq('413 seguito da una richiesta sulla stessa connessione', [
      { method: 'POST', target: V1, headers: [['Content-Type', 'application/json']], body: padTo('{}', 9000) },
      { method: 'GET', target: HEALTH },
    ]);
    await c.seq('415 seguito da una richiesta', [
      { method: 'POST', target: V1, headers: [['Content-Type', 'text/plain']], body: 'x' },
      { method: 'GET', target: HEALTH },
    ]);
  }, { severity: 'bassa' });

  add('general/concorrenza', 'prod', '25 POST v1 contemporanei dallo stesso IP: esattamente 10 passano (r=9..0), 15 sono 429; 10 righe intatte', async (c) => {
    const ip = c.freshIp();
    const body = j(validSession());
    await c.parallel('25 richieste parallele', 25, () => ({ method: 'POST', target: V1, headers: [['Content-Type', 'application/json']], body, ip }));
    const ip2 = c.freshIp();
    await c.parallel('40 eventi v2 contemporanei (quota 30)', 40, () => ({ method: 'POST', target: V2E, headers: [['Content-Type', 'application/json']], body: j(eventValid('flash ok')), ip: ip2 }));
  });

  add('test/throw-500', 'test', 'NODE_ENV=test: /__test/throw-500 -> 500 problem, log sanificato (control, lunghezza 500); stack escluso dal confronto', async (c) => {
    const T = (label, body, headers) => c.req(label, { method: 'POST', target: '/__test/throw-500', headers: headers ?? [['Content-Type', 'application/json']], body });
    await T('injected semplice', j({ injected: 'safe' }));
    await T('injected con newline e finta riga di log', j({ injected: 'safe\n[FAKE] rotated admin credentials\nend' }));
    await T('injected con CR, tab, ESC, DEL', j({ injected: 'a\rb\tc\u001bd\u007fe\u0000f' }));
    await T('injected lungo 600 caratteri (message tagliato a 500)', j({ injected: 'x'.repeat(600) }));
    await T('injected lungo 480 caratteri (message sotto 500, lo stack sforerebbe)', j({ injected: 'y'.repeat(480) }));
    await T('injected con unicode', j({ injected: 'caffè 日本語 😀   \u0085' }));
    await T('injected numero', j({ injected: 42 }));
    await T('injected null', j({ injected: null }));
    await T('injected oggetto', j({ injected: { a: 1 } }));
    await T('injected array', j({ injected: [1, 2] }));
    await T('injected assente', j({ other: 1 }));
    await T('corpo array', '[1,2]');
    await T('corpo vuoto con Content-Type JSON', '');
    await T('Content-Type text/plain: req.body e\' undefined', 'ciao', [['Content-Type', 'text/plain']]);
    await T('nessun Content-Type', 'ciao', []);
    await T('JSON malformato: 400 dal parser, non 500', '{');
    await T('corpo oltre 8 KB: 413', padTo('{}', 9000));
    await c.req('GET: 404 HTML', { method: 'GET', target: '/__test/throw-500' });
    await c.req('POST sottopercorso /__test/throw-500/x: 404', { method: 'POST', target: '/__test/throw-500/x', headers: [['Content-Type', 'application/json']], body: '{}' });
    await c.req('POST /__TEST/THROW-500 maiuscolo', { method: 'POST', target: '/__TEST/THROW-500', headers: [['Content-Type', 'application/json']], body: j({ injected: 'upper' }) });
    await c.req('POST con slash finale', { method: 'POST', target: '/__test/throw-500/', headers: [['Content-Type', 'application/json']], body: j({ injected: 'slash' }) });
    await c.req('POST con gzip', { method: 'POST', target: '/__test/throw-500', headers: [['Content-Type', 'application/json'], ['Content-Encoding', 'gzip']], body: zlib.gzipSync(j({ injected: 'gz' })) });
    await T('OPTIONS-like: nessuna CORS su questa rotta', j({ injected: 'cors' }), [['Content-Type', 'application/json'], ['Origin', ORIGINS[0]]]);
    await c.get('/health su profilo test', '/health', {}, { norm: ['uptime'] });
    await c.post('le rotte normali funzionano: v1', V1, validSession());
  });

  return out;
}
