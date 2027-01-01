// Tracce grezze: POST /api/calib/v2/traces (docs/raw-traces.md). Corpi
// binari sintetici, fixture del contratto e corpi casuali ripetibili dal seme.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { gzipSync, deflateRawSync } from 'node:zlib';
import { def, V2T } from './util.mjs';
import { eventOfType } from '../lib/payloads.mjs';
import { REPO_ROOT, SPEC_DIR } from '../lib/sandbox.mjs';

const BIN = [['Content-Type', 'application/octet-stream']];
const b64 = (f) => Buffer.from(f.base64, 'base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function cases() {
  const { synthTrace, encodeContainer, encodePayload, dayRecord, rng } = await import(path.join(REPO_ROOT, 'ops/calib-telemetry/trace-synth.mjs'));
  const FIX = JSON.parse(fs.readFileSync(path.join(SPEC_DIR, 'contract/traces-v1.fixtures.json'), 'utf8'));
  const PART = synthTrace().parts[0];
  const split = (part) => {
    const H = part.readUInt16LE(6);
    return { header: JSON.parse(part.subarray(20, 20 + H)), text: part.subarray(20, 20 + H).toString(), stored: part.subarray(20 + H) };
  };
  const PAYLOAD = split(synthTrace({ method: 0 }).parts[0]).stored;
  const HEAD = split(PART);

  const out = [];
  const add = (...a) => out.push(def(...a));
  const post = (c, label, body, { headers = BIN, ...opts } = {}) => c.post(label, V2T, body, { headers, ...opts });
  const clean = (c, seed) => c.reboot({ label: 'azzera le tracce e riavvia', seed: (sb) => { fs.rmSync(sb.tracesDir, { recursive: true, force: true }); seed?.(sb); } });
  const day = (ago = 0) => `${new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10)}.sctp`;
  const put = (sb, name, bytes) => { fs.mkdirSync(sb.tracesDir, { recursive: true }); fs.writeFileSync(path.join(sb.tracesDir, name), bytes); };

  add('traces/fixture-valide', 'traces', 'fixture valide del contratto: 204 e byte identici', async (c) => {
    for (const f of FIX.valid) await post(c, f.name, b64(f));
    await c.get('health', '/health');
  });
  add('traces/fixture-invalide', 'traces', 'fixture invalide: stesso 400, niente su disco', async (c) => {
    await clean(c);
    for (const f of FIX.invalid) await post(c, f.name, b64(f));
  });

  add('traces/richiesta', 'traces', 'origine, tipo, codifica, metodi, varianti del percorso', async (c) => {
    for (const o of ['https://martino-vigiani.github.io', 'http://localhost:8741', 'https://example.test', 'null', '', 'https://martino-vigiani.github.io/']) {
      await c.post(`Origin ${JSON.stringify(o)}`, V2T, PART, { headers: [...BIN, ['Origin', o]] });
    }
    for (const t of ['application/octet-stream; charset=x', 'APPLICATION/OCTET-STREAM', 'application/json', 'application/*', '', 'application/octet-stream,x/y', 'application/octet-stream ;']) {
      await post(c, `Content-Type ${JSON.stringify(t)}`, PART, { headers: [['Content-Type', t]] });
    }
    for (const e of ['identity', 'Identity', '', 'gzip', 'br', 'identity, gzip']) {
      await post(c, `Content-Encoding ${JSON.stringify(e)}`, PART, { headers: [...BIN, ['Content-Encoding', e]] });
    }
    await c.req('senza Content-Type', { method: 'POST', target: V2T, body: PART });
    await c.req('senza corpo', { method: 'POST', target: V2T, headers: BIN });
    await post(c, 'corpo vuoto', Buffer.alloc(0));
    for (const t of [`${V2T}/`, `${V2T}?x=1`, V2T.toUpperCase(), `${V2T}/x`, '/api/calib/v2/traces%2f', '/api/calib/v1/traces', '/api/calib/v2/%74races']) {
      await c.post(`percorso ${t}`, t, PART, { headers: BIN });
    }
    for (const method of ['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']) {
      await c.req(method, { method, target: V2T, origin: 'https://martino-vigiani.github.io' });
    }
  });

  add('traces/dimensione', 'traces', 'tetto di 1.000.000 byte, dichiarato e durante la lettura', async (c) => {
    await post(c, '1.000.000 byte: arriva al controllo del contenuto', Buffer.alloc(1_000_000));
    await post(c, '1.000.001 byte', Buffer.alloc(1_000_001));
    await c.req('dichiarati 5 GB, poi il client chiude', { method: 'POST', target: V2T, headers: BIN, body: Buffer.alloc(10), contentLength: 5_000_000_000 }, { hardMs: 1000 });
    await c.req('a pezzi, intero', { method: 'POST', target: V2T, headers: BIN, chunks: [PART.subarray(0, 7), PART.subarray(7, 500), PART.subarray(500)] });
    await c.req('a pezzi, 1.000.001', { method: 'POST', target: V2T, headers: BIN, chunks: [Buffer.alloc(600_000), Buffer.alloc(400_001)] });
    const markers = Array.from({ length: 4096 }, (_, i) => ({ i, t: i, code: i & 255 }));
    const irregular = Array.from({ length: 32 }, (_, i) => ({ i, t: i, id: 0x31, bytes: new Uint8Array(128).fill(i) }));
    await post(c, 'la parte piu\' grande', synthTrace({ total: 12_000, rowLen: 64, markers, irregular, method: 0 }).parts[0]);
  });

  add('traces/rifiuto', 'traces', 'la risposta a un corpo rifiutato arriva quando il corpo e\' finito', async (c) => {
    for (const [type, length] of [['application/octet-stream', 1_500_000], ['text/plain', 50_000]]) {
      const s = net.connect(c.port, '127.0.0.1');
      let got = '';
      s.on('error', () => {});
      s.on('data', (d) => { got += d; });
      s.write(`POST ${V2T} HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: ${c.freshIp()}\r\nContent-Type: ${type}\r\nContent-Length: ${length}\r\n\r\n`);
      s.write(Buffer.alloc(1000));
      await sleep(200);
      const early = got;
      s.write(Buffer.alloc(length - 1000));
      for (let i = 0; i < 200 && !got; i++) await sleep(10);
      c.note(type, [early, got.split('\r\n')[0]]);
      s.destroy();
    }
  });

  add('traces/posti-per-ip', 'traces', 'tre corpi lenti dallo stesso /64: il quarto e\' 503, gli altri passano', async (c) => {
    const socks = [1, 2, 3].map((n) => {
      const s = net.connect(c.port, '127.0.0.1');
      s.on('error', () => {});
      s.write(`POST ${V2T} HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 2001:db8:78:1::${n}\r\nContent-Type: application/octet-stream\r\nContent-Length: 1000\r\n\r\nabc`);
      return s;
    });
    await sleep(200);
    await post(c, 'quarto dello stesso /64', PART, { xff: ['2001:db8:78:1::4'] });
    await post(c, 'un altro /64', PART, { xff: ['2001:db8:78:2::1'] });
    socks.forEach((s) => s.destroy());
    await sleep(200);
    await post(c, 'posti liberi', PART, { xff: ['2001:db8:78:1::5'] });
  });

  add('traces/lento', 'traces', 'corpo che non arriva: 408', async (c) => {
    await c.req('meta\' corpo', { method: 'POST', target: V2T, headers: BIN, body: PART.subarray(0, 50), contentLength: PART.length }, { showClosed: true });
    await post(c, 'dopo si lavora ancora', PART);
  });

  add('traces/intestazione', 'traces', 'JSON dell\'intestazione: casi limite del parser e mutazioni', async (c) => {
    const h = HEAD.header;
    const raw = (label, t) => post(c, label, encodeContainer(t, PAYLOAD));
    await raw('BOM', `\ufeff${HEAD.text}`);
    await raw('spazi attorno', `  ${HEAD.text}\n`);
    await raw('NUL in coda', `${HEAD.text}\0`);
    await raw('chiave ripetuta, vince l\'ultima', HEAD.text.replace('"scope":6', '"scope":1,"scope":6'));
    await raw('numero 1.0 e 6e0', HEAD.text.replace('"v":1,', '"v":1.0,').replace('"scope":6', '"scope":6e0'));
    await raw('-0', HEAD.text.replace('"trace":0', '"trace":-0'));
    await raw('__proto__', HEAD.text.replace('{', '{"__proto__":{"x":1},'));
    await raw('surrogato spaiato', HEAD.text.replace('"1234abcd"', '"\\ud800"'));
    await raw('annidato', '['.repeat(16_000));
    await post(c, 'UTF-8 non valido', encodeContainer(Buffer.from([0x7b, 0xff, 0x7d]), PAYLOAD));
    await post(c, 'UTF-8 con surrogato codificato', encodeContainer(Buffer.concat([Buffer.from('{"v":"'), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from('"}')]), PAYLOAD));
    for (const k of Object.keys(h)) {
      for (const v of [undefined, null, -1, 1.5, 1e300, '', 'x', true, [], {}]) {
        await raw(`${k} = ${JSON.stringify(v)}`, JSON.stringify({ ...h, [k]: v }));
      }
    }
  });

  add('traces/evento', 'traces', 'evento v2 incorporato: contratto e coerenza', async (c) => {
    for (const type of ['quick', 'guided', 'range']) {
      const event = eventOfType(type);
      const { header } = split(synthTrace({ kind: type, sid: event.sid, event, method: 0 }).parts[0]);
      const send = (label, over) => post(c, `${type}: ${label}`, encodeContainer({ ...header, ...over }, PAYLOAD));
      await send('valido', {});
      await send('altro sid', { sid: '00000000' });
      await send('altra scheda', { board: 'BDM-999' });
      await send('altro firmware', { fw: 1 });
      await send('altra app', { app: header.app + 1 });
      for (const k of Object.keys(event)) await send(`evento senza ${k}`, { event: { ...event, [k]: undefined } });
      await send('evento di pagina', { event: eventOfType('landing') });
    }
  });

  add('traces/compressione', 'traces', 'bombe, membri gzip, code, lunghezze e CRC', async (c) => {
    const withStored = (stored, over = {}) => encodeContainer(HEAD.text, PAYLOAD, { over: { stored, ...over } });
    const gz = gzipSync(PAYLOAD);
    await post(c, 'bomba da 90 MB', withStored(gzipSync(Buffer.alloc(90_000_000))));
    await post(c, 'un byte in piu\'', withStored(gzipSync(Buffer.concat([PAYLOAD, Buffer.alloc(1)]))));
    await post(c, 'un byte in meno', withStored(gzipSync(PAYLOAD.subarray(1))));
    await post(c, 'due membri', withStored(Buffer.concat([gz, gzipSync('')])));
    await post(c, 'coda', withStored(Buffer.concat([gz, Buffer.alloc(8)])));
    await post(c, 'troncato', withStored(gz.subarray(0, -9)));
    for (const i of [0, 1, 2, 3, 4, 8, 9, 10, 11, gz.length - 8, gz.length - 4, gz.length - 1]) {
      const b = Buffer.from(gz);
      b[i] ^= 1;
      await post(c, `gzip, byte ${i < 20 ? i : i - gz.length} cambiato`, withStored(b));
    }
    for (const level of [0, 1, 9]) await post(c, `livello ${level}`, withStored(gzipSync(PAYLOAD, { level })));
    await post(c, 'Huffman fisso', withStored(gzipSync(PAYLOAD, { strategy: 4 })));
    const wrap = (raw) => Buffer.concat([gz.subarray(0, 10), raw, gz.subarray(-8)]);
    await post(c, 'blocco vuoto dopo i dati', withStored(wrap(deflateRawSync(PAYLOAD, { finishFlush: 2 }).length ? Buffer.concat([deflateRawSync(PAYLOAD, { finishFlush: 2 }), Buffer.from([1, 0, 0, 0xff, 0xff])]) : gz)));
    await post(c, 'senza blocco finale', withStored(wrap(deflateRawSync(PAYLOAD, { finishFlush: 2 }))));
    await post(c, 'U = 0 con un payload vero', withStored(gz, { U: 0 }));
    const empty = { ...HEAD.header, reports: 0, reportsTotal: 0, pre: 0, markers: 0, rowLen: 1 };
    const none = encodePayload({ reports: [], rowLen: 1, times: [], delays: [] });
    await post(c, 'payload vuoto, gzip', encodeContainer(empty, none));
    await post(c, 'payload vuoto, non compresso', encodeContainer(empty, none, { method: 0 }));
    await post(c, 'payload vuoto che ne contiene uno', encodeContainer(empty, none, { over: { stored: gz } }));
  });

  for (const [n, seed] of [[1, 11], [2, 22], [3, 33], [4, 44]]) {
    add(`traces/casuali-${n}`, 'traces', 'corpi casuali: stesso esito e stessi byte salvati', async (c) => {
      await clean(c);
      const r = rng(seed);
      const bases = [PART, synthTrace({ kind: 'range', total: 3, method: 0 }).parts[0], synthTrace({ kind: 'guided', total: 200, rowLen: 5 }).parts[0], ...FIX.valid.slice(3, 9).map(b64)];
      const rows = [];
      for (let k = 0; k < 400; k++) {
        let b = Buffer.from(bases[Math.floor(r() * bases.length)]);
        const H = b.readUInt16LE(6);
        for (let j = Math.floor(r() * 3) + 1; j > 0; j--) {
          const zone = r();
          const at = zone < 0.25 ? Math.floor(r() * 20) : zone < 0.6 ? 20 + Math.floor(r() * H) : Math.floor(r() * b.length);
          // nell'intestazione cifre e segni: piu' spesso resta JSON
          b[at] = zone >= 0.25 && zone < 0.6 ? 48 + Math.floor(r() * 10) : Math.floor(r() * 256);
        }
        if (r() < 0.1) b = b.subarray(0, Math.floor(r() * b.length));
        if (r() < 0.1) b = Buffer.concat([b, Buffer.alloc(Math.floor(r() * 30), k)]);
        const v = await c.probe({ method: 'POST', target: V2T, headers: BIN, body: b });
        rows.push(v.noResponse ?? `${v.status} ${v.body && JSON.parse(v.body).detail}`);
      }
      c.note('esiti', rows);
    });
  }

  add('traces/coda-spezzata', 'traces', 'riavvio dopo una scrittura interrotta, pezzi rovinati in mezzo, file toccato da fuori', async (c) => {
    const rec = dayRecord(PART);
    const files = {
      'un byte': Buffer.concat([rec, rec.subarray(0, 1)]),
      'solo lunghezza': Buffer.concat([rec, rec.subarray(0, 4)]),
      'quasi intero': Buffer.concat([rec, rec.subarray(0, -1)]),
      zeri: Buffer.concat([rec, Buffer.alloc(150_000)]),
      'rovinato in mezzo': Buffer.concat([rec, Buffer.alloc(70_000, 'SCRT'), rec, rec.subarray(0, 99)]),
      'solo spazzatura': Buffer.alloc(5000, 7),
      vuoto: Buffer.alloc(0),
    };
    const look = (c2) => fs.statSync(path.join(c2.sb.tracesDir, day())).size;
    for (const [label, bytes] of Object.entries(files)) {
      await clean(c, (sb) => put(sb, day(), bytes));
      c.note(`${label}: dimensione dopo l'avvio`, look(c));
      await c.get(`${label}: health`, '/health');
      await post(c, `${label}: si aggiunge`, PART);
      c.note(`${label}: dimensione dopo`, look(c));
    }
    fs.appendFileSync(path.join(c.sb.tracesDir, day()), 'xx');
    await post(c, 'coda aggiunta da fuori', PART);
    fs.rmSync(c.sb.tracesDir, { recursive: true });
    await post(c, 'cartella tolta mentre gira', PART);
    await c.get('health', '/health');
  });

  add('traces/conservazione', 'traces', '365 giorni dal nome; file estranei, collegamenti e cartelle restano', async (c) => {
    await clean(c, (sb) => {
      for (const d of [0, 1, 364, 365, 366, 3000]) put(sb, day(d), d ? 'vecchio' : dayRecord(PART));
      for (const n of ['2001-02-30.sctp', '2001-01-01.sctp.bak', '2001-01-03.SCTP', '.2001-01-01.sctp', 'notes.txt']) put(sb, n, 'x');
      fs.symlinkSync('notes.txt', path.join(sb.tracesDir, '2001-01-01.sctp'));
      fs.mkdirSync(path.join(sb.tracesDir, '2001-01-02.sctp'));
      fs.chmodSync(sb.tracesDir, 0o755);
    });
    await c.get('health', '/health');
    await post(c, 'una parte: cartella di nuovo 700', PART);
  });

  add('traces/errori-disco', 'traces', 'la cartella e\' un file, o non si scrive: 500 e si prosegue', async (c) => {
    await clean(c);
    fs.writeFileSync(c.sb.tracesDir, 'x');
    await post(c, 'traces e\' un file', PART);
    fs.rmSync(c.sb.tracesDir);
    fs.mkdirSync(path.join(c.sb.tracesDir, day()), { recursive: true });
    await post(c, 'il file di oggi e\' una cartella', PART);
    await c.get('ancora vivo', '/api/calib/health');
    await clean(c);
    await post(c, 'dopo', PART);
  });

  // --- quote piccole: 3 al minuto, 3 al giorno, 1,5 MB per IP, 2 MB al giorno, 3 MB in tutto ---
  const big = synthTrace({ total: 12_000, rowLen: 30, method: 0 }).parts[0]; // ~456 KB

  add('tracesquota/per-ip', 'tracesquota', 'parti e byte per IP; anche i rifiuti contano', async (c) => {
    await clean(c);
    await c.burst('quattro di fila', 4, { method: 'POST', target: V2T, headers: BIN, body: PART });
    await c.burst('quattro non valide', 4, { method: 'POST', target: V2T, headers: BIN, body: 'x' });
    await c.burst('byte: 600 KB alla volta', 4, { method: 'POST', target: V2T, headers: BIN, body: Buffer.alloc(600_000) });
    await c.burst('byte: 1 MB e uno', 4, { method: 'POST', target: V2T, headers: BIN, body: Buffer.alloc(1_000_001) });
    await c.burst('tipo sbagliato: non conta', 5, { method: 'POST', target: V2T, headers: [['Content-Type', 'x/y']], body: PART });
    const ip = c.freshIp();
    for (let i = 0; i < 3; i++) await post(c, `parte ${i}`, PART, { ip });
    await post(c, '429', PART, { ip });
    await c.parallel('insieme dallo stesso IP', 6, () => ({ method: 'POST', target: V2T, headers: BIN, body: 'x', ip: '10.77.0.1' }));
  });

  add('tracesquota/chiave', 'tracesquota', 'IPv6 per /64, IPv4 scritto come IPv6, indirizzi strani', async (c) => {
    await clean(c);
    const same = [
      ['2001:db8:0:7::1', '2001:DB8::7:0:0:0:2', '2001:0db8:0000:0007:ffff:ffff:ffff:ffff', '2001:db8:0:7::10.0.0.1'],
      ['2001:db8:0:8::1'],
      ['10.99.1.2', '::ffff:10.99.1.2', '::ffff:a63:102', '::FFFF:10.99.1.2', '0:0:0:0:0:ffff:0a63:0102'],
      ['::1', '::10.99.1.2', '::fffe:10.99.1.2'],
      ['64:ff9b::10.99.1.2', '64:ff9b::1'],
      ['fe80::1%eth0', 'fe80::2%en1', 'fe80::3'],
      ['0x0a.99.1.3', '10.99.1.3', '174260483', '012.99.1.3'],
      ['unknown', 'unknown', '1:2:3', '::ffff:10.99.1', '2001:db8:0:7::1, 10.0.0.1'],
    ];
    for (const ips of same) for (const ip of [...ips, ips[0]]) await post(c, ip, 'x', { xff: [ip] });
  });

  add('tracesquota/di-tutti', 'tracesquota', 'quota del giorno e tetto della cartella, al byte', async (c) => {
    await clean(c);
    for (let i = 0; i < 5; i++) await post(c, `grande ${i}`, big);
    await post(c, 'piccola: ci sta', PART);
    await c.reboot({ label: 'riavvio' });
    await post(c, 'grande dopo il riavvio', big);
    const size = 4 + PART.length;
    for (const [label, extra] of [['al byte', 0], ['uno oltre', 1]]) {
      await clean(c, (sb) => put(sb, day(5), Buffer.alloc(3_000_000 - size + extra)));
      await post(c, `cartella ${label}`, PART);
      await c.get(`cartella ${label}: health`, '/health');
    }
  });

  add('tracesquota/insieme', 'tracesquota', 'due corpi lenti occupano i posti: 503, poi 408 e si libera', async (c) => {
    await clean(c);
    const socks = [1, 2].map((n) => {
      const s = net.connect(c.port, '127.0.0.1');
      s.on('error', () => {});
      s.write(`POST ${V2T} HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 10.78.0.${n}\r\nContent-Type: application/octet-stream\r\nContent-Length: 1000\r\n\r\nabc`);
      return s;
    });
    const first = socks.map((s) => new Promise((res) => { s.once('data', (d) => res(String(d).split('\r\n')[0])); s.once('close', () => res('chiusa')); }));
    await sleep(200);
    await post(c, 'terzo insieme', PART);
    c.note('i due lenti', await Promise.all(first));
    await post(c, 'posti liberi', PART);
    socks.forEach((s) => s.destroy());
  });

  return out;
}
