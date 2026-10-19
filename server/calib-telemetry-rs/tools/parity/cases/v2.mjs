// POST /api/calib/v2/events: contratto (fixture e mutazioni), dimensioni, quote, percorsi.
import fs from 'node:fs';
import path from 'node:path';
import { def, V1, V2E, V2D } from './util.mjs';
import { SPEC_DIR } from '../lib/sandbox.mjs';
import { EVENT_FIXTURES, eventValid, eventOfType, validSession, largestQuick, largestLanding, eventMutants, padTo } from '../lib/payloads.mjs';

const SCHEMA = JSON.parse(fs.readFileSync(path.join(SPEC_DIR, 'contract', 'events-v2.schema.json'), 'utf8'));
const j = JSON.stringify;

const MUTATED = [
  'quick centered', 'quick stable extreme diagnostic', 'quick unstable extreme diagnostic', 'quick stalled recovery with an unverified pass',
  'guided done with escape', 'range incomplete', 'range missing reversal diagnostic', 'flash ok', 'save saved',
  'rest with time since calibration', 'landing after 20 releases',
];

export function cases() {
  const out = [];
  const add = (...a) => out.push(def(...a));
  const norm = (c, label, body, opts) => c.post(label, V2E, body, opts);

  add('v2/fixture-valide', 'prod', 'ogni fixture valida: 204 e una riga = evento + receivedDay', async (c) => {
    for (const { name, event } of EVENT_FIXTURES.valid) await norm(c, name, event);
  });

  add('v2/fixture-invalide', 'prod', 'ogni fixture invalida: stesso detail (messaggio d\'errore del validatore)', async (c) => {
    for (const { name, event } of EVENT_FIXTURES.invalid) await norm(c, name, event);
  });

  add('v2/payload-grandi', 'prod', 'evento quick piu\' grande (16 tentativi), landing piu\' grande, rest legacy senza campi di tempo', async (c) => {
    const quick = await largestQuick();
    const landing = await largestLanding();
    c.note('dimensioni', { quick: Buffer.byteLength(j(quick)), landing: Buffer.byteLength(j(landing)) });
    await norm(c, 'quick piu\' grande', j(quick));
    await norm(c, 'landing piu\' grande', j(landing));
    const legacy = eventOfType('rest');
    for (const k of ['sinceCalS', 'opsSince', 'landings']) delete legacy[k];
    await norm(c, 'rest legacy', legacy);
    await norm(c, 'quick piu\' grande + 1 attempt (17)', j({ ...quick, verification: { ...quick.verification, attempts: [...quick.verification.attempts, quick.verification.attempts[0]] } }));
  });

  add('v2/proto', 'prod', '__proto__ e simili: campo sconosciuto, non un prototipo', async (c) => {
    const base = j(eventValid('flash ok'));
    await norm(c, '__proto__ in testa', base.replace(/^\{/, '{"__proto__":{"polluted":1},'));
    await norm(c, '__proto__ in coda', base.replace(/\}$/, ',"__proto__":{"polluted":1}}'));
    await norm(c, '__proto__ come stringa', base.replace(/\}$/, ',"__proto__":"x"}'));
    await norm(c, 'constructor', base.replace(/\}$/, ',"constructor":{"prototype":{}}}'));
    await norm(c, 'type = "__proto__"', base.replace('"type":"flash"', '"type":"__proto__"'));
    await norm(c, 'type = "constructor"', base.replace('"type":"flash"', '"type":"constructor"'));
    await norm(c, 'type = "toString"', base.replace('"type":"flash"', '"type":"toString"'));
    await norm(c, 'type = "hasOwnProperty"', base.replace('"type":"flash"', '"type":"hasOwnProperty"'));
    await norm(c, 'type mancante', base.replace('"type":"flash",', ''));
    await norm(c, 'type numero', base.replace('"type":"flash"', '"type":1'));
    await norm(c, 'type duplicato (vince l\'ultimo)', base.replace('"type":"flash"', '"type":"nope","type":"flash"'));
    await norm(c, 'chiave "type" scritta con escape', base.replace('"type":', '"\\u0074ype":'));
    await norm(c, 'due volte la stessa chiave valida', base.replace(/\}$/, ',"seq":5}'));
  });

  add('v2/rate-limit', 'prod', 'quota 30/min per IP, header, bucket separato da v1, malformato dopo la quota', async (c) => {
    const ip = c.freshIp();
    const ev = eventValid('save saved');
    for (let i = 1; i <= 31; i++) {
      if (i === 1 || i === 29 || i === 30 || i === 31) await norm(c, `richiesta ${i}`, ev, { ip });
      else await c.burst(`(richiesta ${i} non registrata nei dettagli)`, 1, { method: 'POST', target: V2E, headers: [['Content-Type', 'application/json']], body: j(ev), ip });
    }
    await norm(c, 'malformato dopo la quota: 429', '{', { ip });
    await norm(c, '415 dopo la quota: 429', ev, { ip, headers: [['Content-Type', 'text/plain']] });
    await c.post('v1 dallo stesso IP: bucket separato, passa', V1, validSession(), { ip });
    await c.post('v1 dallo stesso IP: 10 richieste', V1, validSession(), { ip });
  });

  add('v2/v1-separati', 'prod', 'v1 e v2 non si mescolano: contratti, file e bucket', async (c) => {
    const ip = c.freshIp();
    await c.post('v1 valido su v1', V1, validSession(), { ip });
    await c.post('evento v2 su v1', V1, eventValid('flash ok'), { ip });
    await c.post('sessione v1 su v2', V2E, validSession(), { ip });
    await c.post('evento v2 valido su v2', V2E, eventValid('flash ok'), { ip });
    const ip2 = c.freshIp();
    await c.burst('30 eventi v2', 30, { method: 'POST', target: V2E, headers: [['Content-Type', 'application/json']], body: j(eventValid('flash ok')), ip: ip2 });
    await c.post('31esimo evento v2: 429', V2E, eventValid('flash ok'), { ip: ip2 });
    await c.post('v1 dallo stesso IP passa ancora', V1, validSession(), { ip: ip2 });
  });

  add('v2/get-e-metodi', 'prod', 'GET e altri metodi: 404 problem, mai HTML; HEAD senza corpo', async (c) => {
    for (const m of ['GET', 'HEAD', 'DELETE', 'PUT', 'PATCH', 'PROPFIND']) {
      await c.req(`${m} ${V2E}`, { method: m, target: V2E });
      await c.req(`${m} ${V2D}`, { method: m, target: V2D });
      await c.req(`${m} ${V1}`, { method: m, target: V1 });
    }
    await c.req('GET /api/calib/v2', { method: 'GET', target: '/api/calib/v2' });
    await c.req('GET /api/calib/v2/', { method: 'GET', target: '/api/calib/v2/' });
    await c.req('GET /api/calib/v3/events', { method: 'GET', target: '/api/calib/v3/events' });
    await c.req('POST /api/calib/v2/foo', { method: 'POST', target: '/api/calib/v2/foo', headers: [['Content-Type', 'application/json']], body: '{}' });
  });

  add('v2/percorsi-limite-413', 'prod', 'il testo del 413 dipende dal percorso: 4 KB / 8 KB / 512 KB anche quando il parser non e\' quello', async (c) => {
    const big = (n) => padTo('{}', n);
    const T = (label, target, n) => c.req(label, { method: 'POST', target, headers: [['Content-Type', 'application/json']], body: big(n) });
    await T('v2/events 5000 byte', V2E, 5000);
    await T('v2/events 20000 byte', V2E, 20000);
    await T('v2/events/x 5000 byte', `${V2E}/x`, 5000);
    await T('v2/events/x 20000 byte', `${V2E}/x`, 20000);
    await T('v2/eventsX 5000 byte (non e\' un sottopercorso)', `${V2E}X`, 5000);
    await T('v2/eventsX 9000 byte', `${V2E}X`, 9000);
    await T('v2/foo 5000 byte: passa il parser globale, 404', '/api/calib/v2/foo', 5000);
    await T('v2/foo 9000 byte: 413 con testo 4 KB', '/api/calib/v2/foo', 9000);
    await T('v2 (senza altro) 9000 byte', '/api/calib/v2', 9000);
    await T('v2/ 9000 byte', '/api/calib/v2/', 9000);
    await T('v1/foo 9000 byte: 8 KB', '/api/calib/v1/foo', 9000);
    await T('v1/sessions/x 9000 byte: 8 KB', `${V1}/x`, 9000);
    await T('v1 9000 byte', '/api/calib/v1', 9000);
    await T('/api/calib/x 9000 byte: 8 KB', '/api/calib/x', 9000);
    await T('/api/calib 9000 byte', '/api/calib', 9000);
    await T('/x 9000 byte: 8 KB e poi 404 HTML? (413 prima)', '/x', 9000);
    await T('/x 5000 byte: 404 HTML', '/x', 5000);
    await T('diagnostics 600 KB: 512 KB', V2D, 600 * 1024);
    await T('diagnostics/x 600 KB', `${V2D}/x`, 600 * 1024);
    await T('diagnosticsX 20000 byte: parser globale, testo 512 KB', `${V2D}X`, 20000);
    await T('diagnosticsX 600 KB: parser globale 8 KB, testo 512 KB', `${V2D}X`, 600 * 1024);
    await T('v2/DIAGNOSTICS maiuscolo 600 KB: parser montato, testo 8 KB', V2D.toUpperCase(), 600 * 1024);
    await T('V2/EVENTS maiuscolo 5000 byte: parser montato, testo 8 KB', V2E.toUpperCase(), 5000);
    await T('/API/CALIB/V2/FOO 9000 byte: testo 8 KB', '/API/CALIB/V2/FOO', 9000);
    await T('v2//events 5000 byte', '/api/calib/v2//events', 5000);
    await T('v2/events%20 5000 byte', `${V2E}%20`, 5000);
  });

  add('v2/storage-50mb', 'prod', 'events-v2.jsonl a 50 MiB esatti: 507; a 50 MiB - 1 l\'append riesce; il file v1 non conta', async (c) => {
    const limit = 50 * 1024 * 1024;
    c.sb.truncate('events', limit - 1);
    await norm(c, '50 MiB - 1: accettato', eventValid('flash ok'));
    await norm(c, 'ora il file supera il limite: 507', eventValid('flash ok'));
    c.sb.truncate('events', limit);
    await norm(c, 'esattamente 50 MiB: 507', eventValid('flash ok'));
    await norm(c, 'invalido a 50 MiB: 400 prima del 507', '{}');
    c.sb.rm('events');
    c.sb.truncate('sessions', limit);
    await norm(c, 'il file v1 pieno non blocca v2', eventValid('flash ok'));
  }, { slow: true });

  add('v2/cartella-dati', 'prod', 'storage non scrivibile: stat e write falliscono in modi diversi (500 e log)', async (c) => {
    // events-v2.jsonl e' una directory: stat ok (size 4096 / 64), append EISDIR
    c.sb.mkdir('events-v2.jsonl', 0o755);
    await norm(c, 'events-v2.jsonl e\' una directory: 500 in scrittura', eventValid('flash ok'));
    c.sb.rm('events');
  }, { severity: 'bassa' });

  for (const name of MUTATED) {
    add(`v2/mutazioni/${name.replace(/\s+/g, '-')}`, 'prod', `mutazioni di "${name}": togli/null/tipo/forme numeriche/bordi dello schema: stesso detail ogni volta`, async (c) => {
      const base = eventValid(name);
      c.note('fixture', { name, bytes: Buffer.byteLength(j(base)) });
      for (const m of eventMutants(base, SCHEMA)) {
        await c.post(m.label, V2E, m.text);
      }
    });
  }
  return out;
}
