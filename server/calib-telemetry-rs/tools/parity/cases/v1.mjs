// POST /api/calib/v1/sessions: validazione, valori limite, formato di scrittura, quota.
import { def, V1, table } from './util.mjs';
import { validSession, rawSession, rawObj, padTo } from '../lib/payloads.mjs';

const j = JSON.stringify;
const without = (o, k) => { const c = { ...o }; delete c[k]; return c; };

export function cases() {
  const out = [];
  const add = (...a) => out.push(def(...a));

  add('v1/valido', 'prod', 'sessione valida, campi null, ordine delle chiavi del body, riga JSONL', async (c) => {
    await c.post('sessione valida', V1, validSession());
    await c.post('board e fw null', V1, validSession({ board: null, fw: null }));
    await c.post('before e after null', V1, validSession({ before: null, after: null }));
    await c.post('passes vuoto', V1, validSession({ passes: [] }));
    await c.post('passes con 8 elementi', V1, validSession({ passes: [0, 1, 2, 3, 4, 5, 6, 7] }));
    await c.post('chiavi del body in ordine inverso', V1, rawSession({}, ['gateOff', 'gate', 'unstableEvents', 'passes', 'after', 'before', 'fw', 'board', 't']));
    await c.post('timestamp con offset', V1, validSession({ t: '2026-09-09T12:00:00+02:00' }));
    await c.post('board vuota', V1, validSession({ board: '' }));
    await c.post('unstableEvents 0 e 100', V1, validSession({ unstableEvents: 100 }));
    await c.post('gate 0 e gate 1', V1, validSession({ gate: 1 }));
    await c.post('estremi 0 e 200 in before/after', V1, validSession({ before: { off: [0, 200], noise: [200, 0] }, after: { off: [200, 200], noise: [0, 0] } }));
  });

  add('v1/payload-invalidi', 'prod', 'tutti i payload invalidi di calib-telemetry.test.js: stesso detail', async (c) => {
    const s = validSession();
    await table(c, V1, [
      ['body e\' una stringa JSON', '"just a string"'],
      ['body e\' un array JSON', '[1,2,3]'],
      ['body e\' null', 'null'],
      ['body e\' un numero', '42'],
      ['body e\' true', 'true'],
      ['campo board mancante', j(without(s, 'board'))],
      ['campo fw mancante', j(without(s, 'fw'))],
      ['campo before mancante', j(without(s, 'before'))],
      ['campo after mancante', j(without(s, 'after'))],
      ['campo passes mancante', j(without(s, 'passes'))],
      ['campo unstableEvents mancante', j(without(s, 'unstableEvents'))],
      ['campo gate mancante', j(without(s, 'gate'))],
      ['campo gateOff mancante', j(without(s, 'gateOff'))],
      ['campo t mancante', j(without(s, 't'))],
      ['campo extra sconosciuto', j(validSession({ extra: 'nope' }))],
      ['t non e\' RFC 3339', j(validSession({ t: 'not-a-date' }))],
      ['t solo la data', j(validSession({ t: '2026-09-09' }))],
      ['t formato locale', j(validSession({ t: '09/09/2026 10:00:00' }))],
      ['t HTTP-date', j(validSession({ t: 'Wed, 09 Sep 2026 10:00:00 GMT' }))],
      ['t senza fuso', j(validSession({ t: '2026-09-09T10:00:00' }))],
      ['t giorno inesistente', j(validSession({ t: '2026-02-30T10:00:00Z' }))],
      ['t leap second', j(validSession({ t: '2026-09-09T10:00:60Z' }))],
      ['board 21 caratteri', j(validSession({ board: 'x'.repeat(21) }))],
      ['fw stringa', j(validSession({ fw: '3' }))],
      ['fw float', j(validSession({ fw: 3.5 }))],
      ['before senza noise', j(validSession({ before: { off: [1, 1] } }))],
      ['before.off > 200', j(validSession({ before: { off: [201, 1], noise: [1, 1] } }))],
      ['before.off < 0', j(validSession({ before: { off: [-1, 1], noise: [1, 1] } }))],
      ['before.off con un elemento', j(validSession({ before: { off: [1], noise: [1, 1] } }))],
      ['passes con 9 elementi', j(validSession({ passes: Array(9).fill(1) }))],
      ['passes con elemento non numerico', j(validSession({ passes: [1, 'due', 3] }))],
      ['unstableEvents > 100', j(validSession({ unstableEvents: 101 }))],
      ['unstableEvents negativo', j(validSession({ unstableEvents: -1 }))],
      ['unstableEvents non intero', j(validSession({ unstableEvents: 2.5 }))],
      ['gate > 1', j(validSession({ gate: 1.1 }))],
      ['gate < 0', j(validSession({ gate: -0.1 }))],
      ['gateOff stringa', j(validSession({ gateOff: 'true' }))],
      ['JSON malformato', '{ "t": "2026", not valid json'],
    ]);
  });

  add('v1/t-rfc3339', 'prod', 'campo t: offset, minuscole, frazioni, calendario, cifre non ASCII', async (c) => {
    const ts = [
      ['Z maiuscola', '2026-07-20T10:00:00Z'],
      ['t e z minuscole', '2026-07-20t10:00:00z'],
      ['frazione lunghissima', '2026-07-20T10:00:00.123456789012345678Z'],
      ['frazione di una cifra', '2026-07-20T10:00:00.5Z'],
      ['offset +23:59', '2026-07-20T10:00:00+23:59'],
      ['offset -23:59', '2026-07-20T10:00:00-23:59'],
      ['offset -00:00', '2026-07-20T10:00:00-00:00'],
      ['29 febbraio 2024 (bisestile)', '2024-02-29T00:00:00Z'],
      ['29 febbraio 2026 (no)', '2026-02-29T00:00:00Z'],
      ['29 febbraio 2000 (divisibile per 400)', '2000-02-29T00:00:00Z'],
      ['29 febbraio 1900 (secolare, no)', '1900-02-29T00:00:00Z'],
      ['anno 0000', '0000-01-01T00:00:00Z'],
      ['anno 9999', '9999-12-31T23:59:59.999Z'],
      ['23:59:59', '2026-01-01T23:59:59Z'],
      ['31 aprile', '2026-04-31T00:00:00Z'],
      ['31 dicembre', '2026-12-31T00:00:00Z'],
      ['mese 13', '2026-13-01T00:00:00Z'],
      ['mese 00', '2026-00-10T00:00:00Z'],
      ['giorno 00', '2026-01-00T00:00:00Z'],
      ['ora 24', '2026-01-01T24:00:00Z'],
      ['minuto 60', '2026-01-01T00:60:00Z'],
      ['secondo 60', '2026-01-01T00:00:60Z'],
      ['secondo 61', '2026-01-01T00:00:61Z'],
      ['offset +24:00', '2026-01-01T00:00:00+24:00'],
      ['offset +00:60', '2026-01-01T00:00:00+00:60'],
      ['offset senza due punti', '2026-01-01T00:00:00+0200'],
      ['offset solo ore', '2026-01-01T00:00:00+02'],
      ['punto senza cifre', '2026-01-01T00:00:00.Z'],
      ['virgola decimale', '2026-01-01T00:00:00,5Z'],
      ['spazio al posto di T', '2026-01-01 00:00:00Z'],
      ['spazio iniziale', ' 2026-01-01T00:00:00Z'],
      ['spazio finale', '2026-01-01T00:00:00Z '],
      ['newline finale', '2026-01-01T00:00:00Z\n'],
      ['cifre arabo-indiche', '٢٠٢٦-01-01T00:00:00Z'],
      ['cifre fullwidth', '２０２６-01-01T00:00:00Z'],
      ['senza zeri iniziali', '2026-1-1T0:0:0Z'],
      ['anno con segno', '+002026-01-01T00:00:00Z'],
      ['stringa lunga 5000 caratteri', 'x'.repeat(5000)],
      ['stringa vuota', ''],
    ];
    await table(c, V1, ts.map(([label, t]) => [`t: ${label}`, j(validSession({ t }))]));
    await table(c, V1, [
      ['t numero', rawSession({ t: '20260101' })],
      ['t null', rawSession({ t: 'null' })],
      ['t true', rawSession({ t: 'true' })],
      ['t array', rawSession({ t: '["2026-01-01T00:00:00Z"]' })],
      ['t oggetto', rawSession({ t: '{}' })],
      ['t escape unicode (\\u0032\\u0030...)', rawSession({ t: '"\\u0032026-01-01T00:00:00Z"' })],
    ]);
  });

  add('v1/board', 'prod', 'board: 20 unita\' UTF-16 (emoji = 2), surrogati spaiati, controlli, non ASCII', async (c) => {
    const e = '😀'; // 2 unita'
    const rows = [
      ['20 ASCII', rawSession({ board: j('a'.repeat(20)) })],
      ['21 ASCII', rawSession({ board: j('a'.repeat(21)) })],
      ['10 emoji = 20 unita\'', rawSession({ board: j(e.repeat(10)) })],
      ['10 emoji + a = 21 unita\'', rawSession({ board: j(`${e.repeat(10)}a`) })],
      ['9 emoji + ab = 20', rawSession({ board: j(`${e.repeat(9)}ab`) })],
      ['11 emoji', rawSession({ board: j(e.repeat(11)) })],
      ['surrogato alto spaiato \\ud800', rawSession({ board: '"\\ud800"' })],
      ['surrogato basso spaiato \\udc00', rawSession({ board: '"\\udc00"' })],
      ['surrogato alto + lettera', rawSession({ board: '"\\ud83dx"' })],
      ['coppia surrogata come escape', rawSession({ board: '"\\ud83d\\ude00"' })],
      ['basso poi alto (ordine invertito)', rawSession({ board: '"\\ude00\\ud83d"' })],
      ['20 surrogati alti spaiati', rawSession({ board: `"${'\\ud800'.repeat(20)}"` })],
      ['21 surrogati alti spaiati', rawSession({ board: `"${'\\ud800'.repeat(21)}"` })],
      ['NUL \\u0000', rawSession({ board: '"a\\u0000b"' })],
      ['controlli \\u0001 \\u001f', rawSession({ board: '"\\u0001\\u001f"' })],
      ['\\b \\t \\n \\f \\r', rawSession({ board: '"\\b\\t\\n\\f\\r"' })],
      ['DEL \\u007f', rawSession({ board: '"\\u007f"' })],
      ['virgolette e backslash', rawSession({ board: '"a\\"b\\\\c"' })],
      ['slash escapato \\/', rawSession({ board: '"a\\/b"' })],
      ['U+2028 e U+2029', rawSession({ board: '"\\u2028\\u2029"' })],
      ['U+FFFF e U+FFFE', rawSession({ board: '"\\uffff\\ufffe"' })],
      ['U+10FFFF (coppia)', rawSession({ board: '"\\udbff\\udfff"' })],
      ['caratteri accentati', rawSession({ board: j('caffè-ÀÉÎ') })],
      ['CJK', rawSession({ board: j('日本語ボード') })],
      ['combinanti', rawSession({ board: j('e\u0301e\u0301') })],
      ['< > & e apici', rawSession({ board: j('<b>&\'"') })],
      ['escape \\u0041 equivale ad A', rawSession({ board: '"\\u0041BC"' })],
      ['board numero', rawSession({ board: '5' })],
      ['board true', rawSession({ board: 'true' })],
      ['board array', rawSession({ board: '["a"]' })],
      ['board oggetto', rawSession({ board: '{}' })],
      ['board omessa', rawSession({ board: undefined })],
    ];
    await table(c, V1, rows);
    // byte non UTF-8 dentro la stringa: body-parser decodifica con U+FFFD
    const bad = (bytes) => Buffer.concat([Buffer.from('{"t":"2026-07-20T10:00:00.000Z","board":"'), Buffer.from(bytes), Buffer.from('","fw":3,"before":null,"after":null,"passes":[],"unstableEvents":0,"gate":0.5,"gateOff":false}')]);
    await table(c, V1, [
      ['byte 0xFF nella stringa', bad([0x61, 0xff, 0x62])],
      ['overlong C0 80', bad([0xc0, 0x80])],
      ['surrogato CESU ED A0 80', bad([0xed, 0xa0, 0x80])],
      ['sequenza troncata E2 82', bad([0xe2, 0x82])],
      ['UTF-8 valido (e con accento)', bad([0xc3, 0xa8])],
    ]);
  });

  add('v1/board-invalid-utf8', 'prod', 'byte non UTF-8 fuori dalle stringhe e NUL nel body', async (c) => {
    const base = Buffer.from(rawSession());
    await table(c, V1, [
      ['NUL dopo il JSON', Buffer.concat([base, Buffer.from([0])])],
      ['0xFF dopo il JSON', Buffer.concat([base, Buffer.from([0xff])])],
      ['0xFF prima del JSON', Buffer.concat([Buffer.from([0xff]), base])],
    ]);
  }, { severity: 'bassa' });

  add('v1/slot-before-after', 'prod', 'before/after: ordine delle chiavi conservato, chiavi extra, duplicate, __proto__', async (c) => {
    const slot = (inner) => `{${inner}}`;
    await table(c, V1, [
      ['before con chiavi invertite {noise, off}', rawSession({ before: '{"noise":[5,8],"off":[10,20]}' })],
      ['after con chiavi invertite', rawSession({ after: '{"noise":[1,1],"off":[1,2]}' })],
      ['before con chiave extra', rawSession({ before: '{"off":[1,1],"noise":[1,1],"x":1}' })],
      ['before senza off', rawSession({ before: '{"noise":[1,1]}' })],
      ['before senza noise', rawSession({ before: '{"off":[1,1]}' })],
      ['before vuoto {}', rawSession({ before: '{}' })],
      ['before array', rawSession({ before: '[[1,1],[1,1]]' })],
      ['before stringa', rawSession({ before: '"x"' })],
      ['before numero 0', rawSession({ before: '0' })],
      ['before false', rawSession({ before: 'false' })],
      ['off duplicata: vince l\'ultima, posizione della prima', rawSession({ before: slot('"off":[1,1],"noise":[2,2],"off":[3,3]') })],
      ['noise duplicata', rawSession({ before: slot('"noise":[1,1],"off":[2,2],"noise":[9,9]') })],
      ['off duplicata con valore non valido in mezzo', rawSession({ before: slot('"off":[999,1],"noise":[2,2],"off":[3,3]') })],
      ['chiavi con escape unicode (\\u006ff = off)', rawSession({ before: slot('"\\u006ff":[1,1],"noise":[2,2]') })],
      ['\\u006f\\u0066\\u0066 = off', rawSession({ before: slot('"\\u006f\\u0066\\u0066":[1,1],"noise":[2,2]') })],
      ['__proto__ dentro before', rawSession({ before: slot('"off":[1,1],"noise":[2,2],"__proto__":1') })],
      ['__proto__ al posto di off', rawSession({ before: slot('"__proto__":[1,1],"noise":[2,2]') })],
      ['off con 3 elementi', rawSession({ before: slot('"off":[1,1,1],"noise":[2,2]') })],
      ['off con stringhe', rawSession({ before: slot('"off":["1","1"],"noise":[2,2]') })],
      ['off con null', rawSession({ before: slot('"off":[null,1],"noise":[2,2]') })],
      ['off nidificato', rawSession({ before: slot('"off":[[1],1],"noise":[2,2]') })],
      ['off 200.0000000001', rawSession({ before: slot('"off":[200.0000000001,1],"noise":[2,2]') })],
      ['off -1e-300', rawSession({ before: slot('"off":[-1e-300,1],"noise":[2,2]') })],
      ['off -0', rawSession({ before: slot('"off":[-0,-0],"noise":[2,2]') })],
      ['off 1E400 (infinito)', rawSession({ before: slot('"off":[1E400,1],"noise":[2,2]') })],
      ['off -1E400', rawSession({ before: slot('"off":[-1E400,1],"noise":[2,2]') })],
      ['off 1e2 = 100', rawSession({ before: slot('"off":[1e2,1.0],"noise":[2,2]') })],
      ['off 1e-7', rawSession({ before: slot('"off":[1e-7,5e-324],"noise":[2,2]') })],
      ['off 0.1 e 0.30000000000000004', rawSession({ before: slot('"off":[0.1,0.30000000000000004],"noise":[2,2]') })],
      ['off 199.99999999999997', rawSession({ before: slot('"off":[199.99999999999997,199.9999999999999],"noise":[0.000001,0.0000001]') })],
      ['noise 1.7976931348623157e308 (fuori range)', rawSession({ before: slot('"off":[1,1],"noise":[1.7976931348623157e308,1]') })],
      ['off con spazi e newline nel JSON', rawSession({ before: '{ "off" : [ 1 , 2 ] ,\n "noise":[3,\t4] }' })],
    ]);
  });

  add('v1/chiavi-top-level', 'prod', 'chiavi sconosciute: ordine di Object.keys (numeriche prima), duplicate, __proto__, escape', async (c) => {
    const base = ['"t":"2026-07-20T10:00:00.000Z"', '"board":"v1.2"', '"fw":3', '"before":null', '"after":null', '"passes":[]', '"unstableEvents":0', '"gate":0.5', '"gateOff":false'];
    const obj = (...extra) => `{${[...extra, ...base].join(',')}}`;
    const objEnd = (...extra) => `{${[...base, ...extra].join(',')}}`;
    await table(c, V1, [
      ['chiave "zzz"', objEnd('"zzz":1')],
      ['chiave "0"', objEnd('"0":1')],
      ['"zzz" poi "10" poi "2": le numeriche vanno prima', objEnd('"zzz":1', '"10":2', '"2":3')],
      ['"b" poi "a": ordine di inserimento', objEnd('"b":1', '"a":2')],
      ['"a" all\'inizio e "0" alla fine', obj('"a":1').replace(/}$/, ',"0":1}')],
      ['chiave numerica grande "4294967295" (non e\' un indice)', objEnd('"4294967295":1', '"1":1')],
      ['chiave "4294967294" (indice massimo)', objEnd('"4294967295":1', '"4294967294":1')],
      ['chiave "-1"', objEnd('"-1":1', '"1":1')],
      ['chiave "01" (non e\' un indice)', objEnd('"01":1', '"1":1')],
      ['chiave "1.5"', objEnd('"1.5":1', '"2":1')],
      ['chiave vuota ""', objEnd('"":1')],
      ['chiave con spazio "t "', objEnd('"t ":1')],
      ['chiave maiuscola "T"', objEnd('"T":1')],
      ['chiave "__proto__" (oggetto)', objEnd('"__proto__":{"polluted":1}')],
      ['chiave "__proto__" prima di tutto', obj('"__proto__":1')],
      ['chiave "constructor"', objEnd('"constructor":1')],
      ['chiave "toString"', objEnd('"toString":1')],
      ['chiave "hasOwnProperty"', objEnd('"hasOwnProperty":1')],
      ['chiave unicode "caffè"', objEnd('"caffè":1')],
      ['chiave con emoji', objEnd('"😀":1')],
      ['chiave con newline', objEnd('"a\\nb":1')],
      ['chiave con virgolette', objEnd('"a\\"b":1')],
      ['chiave con surrogato spaiato', objEnd('"\\ud800":1')],
      ['due sconosciute uguali', objEnd('"x":1', '"x":2')],
      ['t duplicato: vince l\'ultimo (valido)', `{"t":"bad",${base.slice(1).join(',')},"t":"2026-07-20T10:00:00.000Z"}`],
      ['t duplicato: l\'ultimo e\' invalido', `{${base.join(',')},"t":"bad"}`],
      ['board duplicata', `{${base.join(',')},"board":null}`],
      ['fw duplicato (intero poi float)', `{${base.join(',')},"fw":1.5}`],
      ['chiave scritta con escape (\\u0074 = t)', `{"\\u0074":"2026-07-20T10:00:00.000Z",${base.slice(1).join(',')}}`],
      ['chiave \\u0062oard = board', `{${base.filter((b) => !b.startsWith('"board"')).join(',')},"\\u0062oard":"x"}`],
      ['tutti i campi duplicati', `{${base.join(',')},${base.join(',')}}`],
      ['oggetto vuoto', '{}'],
      ['oggetto con solo t', '{"t":"2026-07-20T10:00:00.000Z"}'],
      ['una sola chiave sconosciuta', '{"a":1}'],
      ['chiavi numeriche e mancanti insieme', '{"1":1,"0":0}'],
    ]);
  });

  add('v1/numeri', 'prod', 'numeri esotici: 1e2, 1.0, -0, 1E400, 1e-7, 1e21, 0.1, 2^53, interi enormi', async (c) => {
    const nums = ['1e2', '1.0', '-0', '1E400', '-1E400', '1e-7', '1e21', '0.1', '123456789012345678901234', '5e-324', '1.7976931348623157e308', '4.35', '0.000001', '0.0000001', '1e20', '123456789012345680000', '9007199254740993', '1e300', '2.5e0', '0e0', '0.0', '-0.0', '1E2', '1e+2', '100e-2', '12345678901234567890', '0.30000000000000004', '1.0000000000000002', '0.99999999999999994', '3.0e0'];
    for (const n of nums) {
      await c.post(`fw = ${n}`, V1, rawSession({ fw: n }));
      await c.post(`passes = [${n}, ${n}]`, V1, rawSession({ passes: `[${n},${n}]` }));
      await c.post(`gate = ${n}`, V1, rawSession({ gate: n }));
      await c.post(`unstableEvents = ${n}`, V1, rawSession({ unstableEvents: n }));
      await c.post(`before.off[0] = ${n}`, V1, rawSession({ before: `{"off":[${n},1],"noise":[1,1]}` }));
    }
  });

  add('v1/tipi-campi', 'prod', 'tipi sbagliati per ogni campo', async (c) => {
    const types = ['null', 'true', 'false', '0', '1', '-1', '1.5', '""', '"0"', '[]', '{}', '[1]', '{"a":1}'];
    for (const f of ['fw', 'before', 'after', 'passes', 'unstableEvents', 'gate', 'gateOff']) {
      for (const t of types) await c.post(`${f} = ${t}`, V1, rawSession({ [f]: t }));
    }
    for (const t of ['null', '1', '[]', '"a"', '{}']) await c.post(`gateOff = ${t}`, V1, rawSession({ gateOff: t }));
    await c.post('passes con null', V1, rawSession({ passes: '[1,null]' }));
    await c.post('passes con nidificato', V1, rawSession({ passes: '[[1]]' }));
    await c.post('passes con booleano', V1, rawSession({ passes: '[true]' }));
    await c.post('passes con 1E400', V1, rawSession({ passes: '[1E400]' }));
    await c.post('passes con 8 numeri enormi', V1, rawSession({ passes: '[1e308,-1e308,1e-308,5e-324,1e21,1e-7,123456789012345678901234,0.1]' }));
    await c.post('passes [] con spazi', V1, rawSession({ passes: '[ ]' }));
  });

  add('v1/json-sintassi', 'prod', 'JSON malformato o al limite: apici, virgole, commenti, NaN, profondita\'', async (c) => {
    const ok = rawSession();
    await table(c, V1, [
      ['vuoto "{"', '{'],
      ['solo "}"', '}'],
      ['virgola finale', ok.replace(/}$/, ',}')],
      ['apici singoli', ok.replace(/"/g, "'")],
      ['chiavi senza apici', '{t:1}'],
      ['commento //', `${ok}//x`],
      ['commento /* */', `/*x*/${ok}`],
      ['NaN come numero', rawSession({ gate: 'NaN' })],
      ['Infinity come numero', rawSession({ gate: 'Infinity' })],
      ['undefined', rawSession({ gate: 'undefined' })],
      ['numero con zeri iniziali', rawSession({ fw: '007' })],
      ['numero con + davanti', rawSession({ fw: '+3' })],
      ['numero esadecimale', rawSession({ fw: '0x10' })],
      ['numero ".5"', rawSession({ gate: '.5' })],
      ['numero "5."', rawSession({ gate: '1.' })],
      ['stringa con newline letterale', ok.replace('v1.2', 'v1\n2')],
      ['stringa con tab letterale', ok.replace('v1.2', 'v1\t2')],
      ['escape non valido \\x', ok.replace('v1.2', 'v\\x1')],
      ['escape \\u troncato', ok.replace('v1.2', 'v\\u12')],
      ['due oggetti di fila', `${ok}${ok}`],
      ['oggetto e spazzatura', `${ok} x`],
      ['oggetto e virgola', `${ok},`],
      ['nulla ("")', ''],
      ['solo spazi', '   '],
      ['solo newline', '\n\n'],
      ['spazi attorno al JSON valido', `  \n\t${ok}\r\n  `],
      ['BOM UTF-8 davanti', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(ok)])],
      ['BOM UTF-8 dopo', Buffer.concat([Buffer.from(ok), Buffer.from([0xef, 0xbb, 0xbf])])],
      ['NUL dentro una stringa (byte)', Buffer.from(ok.replace('v1.2', 'v\u00001'))],
      ['array nidificato 100 livelli', `${'['.repeat(100)}${']'.repeat(100)}`],
      ['array nidificato 2000 livelli', `${'['.repeat(2000)}${']'.repeat(2000)}`],
      ['array non chiuso 4000 livelli', '['.repeat(4000)],
      ['oggetto nidificato a 50 livelli (campo "a")', `${'{"a":'.repeat(50)}1${'}'.repeat(50)}`],
    ]);
  });

  add('v1/profondita', 'prod', 'oggetti molto nidificati: Node li accetta fino a migliaia di livelli', async (c) => {
    for (const depth of [100, 127, 128, 129, 200, 500, 1000, 1500]) {
      await c.post(`oggetto annidato a ${depth} livelli come valore di "extra"`, V1, `{"extra":${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}}`);
      await c.post(`array annidato a ${depth} livelli in passes`, V1, rawSession({ passes: `[${'['.repeat(depth)}${']'.repeat(depth)}]` }));
    }
  }, { severity: 'bassa' });

  add('v1/dimensioni', 'prod', 'limite 8 KB: 8192 passa, 8193 no (Content-Length e chunked)', async (c) => {
    const json = rawSession();
    await c.post('8192 byte', V1, padTo(json, 8192));
    await c.post('8193 byte', V1, padTo(json, 8193));
    await c.post('8191 byte', V1, padTo(json, 8191));
    const body8192 = Buffer.from(padTo(json, 8192));
    const body8193 = Buffer.from(padTo(json, 8193));
    await c.req('8192 byte chunked (2 chunk)', { method: 'POST', target: V1, headers: [['Content-Type', 'application/json']], chunks: [body8192.subarray(0, 5000), body8192.subarray(5000)] });
    await c.req('8193 byte chunked (2 chunk)', { method: 'POST', target: V1, headers: [['Content-Type', 'application/json']], chunks: [body8193.subarray(0, 5000), body8193.subarray(5000)] });
    await c.post('passes con 2000 numeri (>8 KB)', V1, validSession({ passes: Array(2000).fill(1.23456789) }));
    await c.post('JSON valido enorme 100 KB', V1, padTo(json, 100 * 1024));
    await c.post('JSON malformato enorme 20 KB', V1, `{"a":"${'x'.repeat(20000)}`);
    await c.post('board non UTF-8: 8192 byte con multibyte', V1, padTo(rawSession({ board: j('è') }), 8192));
  });

  add('v1/log-injection', 'prod', 'JSON malformato con newline iniettate: il log non riporta il body', async (c) => {
    await c.post('newline e finta riga di log', V1, '{"a":\n[FAKE] rotated admin credentials\n}');
    await c.post('carriage return', V1, '{"a":\r[FAKE2] x\r}');
    await c.post('sequenza ANSI', V1, '{"a":\u001b[31mFAKE3\u001b[0m}');
    await c.post('body con testo lungo', V1, `{"a":${'FAKE4 '.repeat(500)}}`);
  });

  add('v1/rate-limit', 'prod', 'quota 10/min per IP: 11 richieste, header, bucket per IP, richieste non POST', async (c) => {
    const ip = c.freshIp();
    for (let i = 1; i <= 11; i++) await c.post(`richiesta ${i}`, V1, validSession({ unstableEvents: i }), { ip });
    await c.post('malformata dopo la quota: 429 e non 400', V1, '{', { ip });
    await c.post('415 dopo la quota: 429 e non 415', V1, validSession(), { ip, headers: [['Content-Type', 'text/plain']] });
    await c.post('IP diverso: ha il suo bucket', V1, validSession());
    await c.req('GET non consuma la quota', { method: 'GET', target: V1, ip });
    await c.req('PUT non consuma la quota', { method: 'PUT', target: V1, ip, headers: [['Content-Type', 'application/json']], body: j(validSession()) });
    await c.post('POST con corpo valido, ma altro IP, resta 204', V1, validSession(), { ip: c.freshIp() });
  });

  add('v1/rate-limit-errori', 'prod', 'ogni richiesta (anche 400, 413, 415) consuma la quota e porta RateLimit', async (c) => {
    const ip = c.freshIp();
    await c.post('204', V1, validSession(), { ip });
    await c.post('400 validazione', V1, '{}', { ip });
    await c.post('400 JSON', V1, '{', { ip });
    await c.post('413', V1, padTo(rawSession(), 9000), { ip });
    await c.post('415 text/plain', V1, validSession(), { ip, headers: [['Content-Type', 'text/plain']] });
    await c.post('415 charset', V1, validSession(), { ip, headers: [['Content-Type', 'application/json; charset=iso-8859-1']] });
    await c.post('415 encoding', V1, validSession(), { ip, headers: [['Content-Encoding', 'x-unsupported']] });
    await c.post('204 di nuovo', V1, validSession(), { ip });
    await c.post('sottopercorso /x: conta ma poi 404', `${V1}/x`, validSession(), { ip });
    await c.post('maiuscole: stesso bucket', V1.toUpperCase(), validSession(), { ip });
    await c.post('decima richiesta', V1, validSession(), { ip });
    await c.post('undicesima: 429', V1, validSession(), { ip });
  });

  add('v1/storage-50mb', 'prod', 'file da esattamente 50 MiB: 507; a 50 MiB - 1 l\'append riesce', async (c) => {
    const limit = 50 * 1024 * 1024;
    c.sb.truncate('sessions', limit - 1);
    await c.post('50 MiB - 1: accettata', V1, validSession());
    await c.post('ora il file supera il limite: 507', V1, validSession());
    c.sb.truncate('sessions', limit);
    await c.post('esattamente 50 MiB: 507', V1, validSession());
    await c.post('507 non valida il body: payload invalido => 400 prima del 507', V1, '{}');
    c.sb.truncate('sessions', limit + 1);
    await c.post('50 MiB + 1: 507', V1, validSession());
    c.sb.rm('sessions');
    await c.post('file rimosso: di nuovo 204', V1, validSession());
  }, { slow: true });

  add('v1/prima-scrittura', 'fresh', 'data/ assente: la prima sessione crea la cartella con i permessi di umask', async (c) => {
    c.sb.rm('data');
    c.note('data/ prima', { exists: c.sb.exists('data') });
    await c.post('prima sessione', V1, validSession());
    await c.post('seconda sessione', V1, validSession({ unstableEvents: 1 }));
  });

  return out;
}
