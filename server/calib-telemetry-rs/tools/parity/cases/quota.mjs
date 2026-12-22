// Quote dei report diagnostici (profilo quota: 3 report/giorno, 2400 byte/giorno, 5 file, 2 per IP al giorno, 1 MiB).
import { def, V2D } from './util.mjs';
import { diagValid } from '../lib/payloads.mjs';

const j = JSON.stringify;
const N = { norm: ['code'] };
const SMALL = () => diagValid(1);
const LARGE = () => diagValid(0);
const DAY = 86_400_000;

/** Lunghezza in byte del file che il server scrive per `report` (JSON + receivedDay + \n). */
const recBytes = (c, report) => Buffer.byteLength(`${j({ ...JSON.parse(j(report)), receivedDay: c.today })}\n`);

export function cases() {
  const out = [];
  const add = (...a) => out.push(def(...a));
  const post = (c, label, body, opts = {}) => c.post(label, V2D, body, { ...N, ...opts });
  const clean = (c, seed) => c.reboot({ reset: true, seed, label: 'azzera diagnostics/ e riavvia' });
  const seedOld = (names, daysAgo = 10, bytes = 10) => (sb) => names.forEach((n, i) => sb.seedReport(n, { daysAgo: daysAgo + i, bytes }));

  add('quota/giorno-in-report', 'quota', '3 report al giorno da IP diversi, poi 507 con Retry-After fino a mezzanotte UTC (anche per un body malformato)', async (c) => {
    await clean(c);
    for (let i = 1; i <= 3; i++) await post(c, `report ${i}`, SMALL());
    await post(c, 'quarto: 507 daily capacity', SMALL());
    await post(c, 'malformato: 507 (prima del parse)', '{');
    await post(c, '415: 507 (prima del controllo del tipo)', SMALL(), { headers: [['Content-Type', 'text/plain']] });
    await c.get('GET: 404 come sempre', V2D);
    await c.post('eventi v2 non toccati', '/api/calib/v2/events', { v: 2 });
  });

  add('quota/giorno-in-byte', 'quota', 'quota in byte: il report che la supererebbe non si scrive; uno piu\' piccolo ci sta ancora', async (c) => {
    await clean(c);
    await post(c, 'piccolo 1', SMALL());
    await post(c, 'piccolo 2', SMALL());
    c.note('byte', { small: recBytes(c, SMALL()), large: recBytes(c, LARGE()) });
    await post(c, 'grande: 507 per i byte del giorno', LARGE());
    await post(c, 'piccolo 3: ci sta', SMALL());
  });

  add('quota/giorno-in-byte-bordo', 'quota', 'quota giornaliera in byte al bordo: record che fa esattamente 2400 passa, 2401 no', async (c) => {
    const s = recBytes(c, SMALL());
    // un file di oggi che occupa 2400 - s byte: il record piccolo ci sta esattamente
    await clean(c, (sb) => sb.seedReport('SC-ZZZZZZZZ.json', { daysAgo: 0, bytes: 2400 - s }));
    await post(c, 'record esattamente alla soglia (day bytes + record = 2400)', SMALL());
    await clean(c, (sb) => sb.seedReport('SC-ZZZZZZZZ.json', { daysAgo: 0, bytes: 2400 - s + 1 }));
    await post(c, 'un byte oltre la soglia: 507', SMALL());
    await clean(c, (sb) => sb.seedReport('SC-ZZZZZZZZ.json', { daysAgo: 1, bytes: 2400 }));
    await post(c, 'file di ieri non conta per la quota del giorno', SMALL());
  });

  add('quota/tetto-cartella-bordo', 'quota', 'tetto della cartella (1 MiB) al bordo: il record che arriva a 1048576 passa, +1 no (507 senza Retry-After)', async (c) => {
    const s = recBytes(c, SMALL());
    const limit = 1024 * 1024;
    await clean(c, (sb) => sb.seedReport('SC-ZZZZZZZZ.json', { daysAgo: 3, bytes: limit - s }));
    await post(c, 'record che porta la cartella a 1048576', SMALL());
    await clean(c, (sb) => sb.seedReport('SC-ZZZZZZZZ.json', { daysAgo: 3, bytes: limit - s + 1 }));
    await post(c, 'un byte oltre il tetto: 507', SMALL());
    await clean(c, (sb) => sb.seedReport('SC-ZZZZZZZZ.json', { daysAgo: 3, bytes: limit }));
    await post(c, 'cartella esattamente al tetto: 507', SMALL());
    await post(c, 'malformato con la cartella piena: 507 (controllo prima del parse solo se bytes+0 > limite)', '{');
  });

  add('quota/riavvio-ricostruisce', 'quota', 'la quota del giorno sopravvive a un riavvio (si ricostruisce dai mtime) e non conta i giorni prima', async (c) => {
    await clean(c, (sb) => { sb.seedReport('SC-AAAAAAAA.json', { daysAgo: 1, bytes: 600 }); sb.seedReport('SC-AAAAAAAB.json', { daysAgo: 2, bytes: 600 }); });
    await post(c, 'report 1', SMALL());
    await post(c, 'report 2', SMALL());
    await c.reboot({ label: 'riavvio (scansione all\'avvio)' });
    await post(c, 'terzo del giorno: i report dei giorni prima non contano', SMALL());
    await post(c, 'quarto: 507, i tre di oggi contano anche dopo la scansione', SMALL());
    await c.reboot({ label: 'secondo riavvio' });
    await post(c, 'dopo il riavvio la quota e\' ancora piena', SMALL());
  });

  add('quota/tetto-file', 'quota', 'tetto di 5 file: 507 senza Retry-After; la pulizia a 180 giorni libera un posto', async (c) => {
    await clean(c, seedOld(['SC-AAAAAAAA.json', 'SC-AAAAAAAB.json', 'SC-AAAAAAAC.json', 'SC-AAAAAAAD.json', 'SC-AAAAAAAE.json']));
    await post(c, 'cartella con 5 file: 507 configured capacity', SMALL());
    await post(c, 'malformato: 507', '{');
    await c.reboot({ seed: (sb) => sb.seedReport('SC-BBBBBBBB.json', { daysAgo: 181, bytes: 10 }), label: 'riavvio con un report vecchio di 181 giorni in piu\'' });
    await post(c, 'ora e\' tornato a 5 (1 vecchio cancellato): 507', SMALL());
    await c.reboot({ seed: (sb) => sb.rm('diag/SC-AAAAAAAE.json'), label: 'riavvio dopo aver tolto un file a mano' });
    await post(c, 'con 4 file c\'e\' posto', SMALL());
    await post(c, 'e ora 5: 507', SMALL());
    // file estranei e sottocartelle non contano nel tetto
    await clean(c, (sb) => { seedOld(['SC-AAAAAAAA.json', 'SC-AAAAAAAB.json', 'SC-AAAAAAAC.json', 'SC-AAAAAAAD.json'])(sb); sb.seedReport('notes.txt', { daysAgo: 1, bytes: 5 }); sb.seedReport('SC-aaaaaaaa.json', { daysAgo: 1, bytes: 5 }); sb.mkdir('diag/sub'); });
    await post(c, '4 report + 3 estranei: ci sta', SMALL());
    await post(c, 'cinque report: 507', SMALL());
  });

  add('quota/avviso-80', 'quota', 'avviso nel log una volta sola sopra l\'80% (file o byte), di nuovo dopo un riavvio', async (c) => {
    await clean(c, seedOld(['SC-AAAAAAAA.json', 'SC-AAAAAAAB.json', 'SC-AAAAAAAC.json'], 5));
    await post(c, 'quarto file: 4 di 5 = 80%, avviso', SMALL());
    await post(c, 'quinto file: sempre sopra, nessun nuovo avviso', SMALL());
    await c.reboot({ label: 'riavvio con 5 file: avviso di nuovo' });
    await clean(c, (sb) => sb.seedReport('SC-AAAAAAAA.json', { daysAgo: 5, bytes: 900 * 1024 }));
    await c.reboot({ label: 'riavvio con 900 KB: avviso per i byte' });
    await clean(c, (sb) => sb.seedReport('SC-AAAAAAAA.json', { daysAgo: 5, bytes: 838861 }));
    await post(c, 'cartella a 838861+record byte: sopra 80% di 1 MiB', SMALL());
    await clean(c, (sb) => sb.seedReport('SC-AAAAAAAA.json', { daysAgo: 5, bytes: 838400 }));
    await post(c, 'sotto 80% prima, sopra dopo', SMALL());
  });

  add('quota/ip-giorno', 'quota', 'tetto per IP sulle 24 ore (2): il terzo e\' 429 con Retry-After > 3600; un altro IP usa la quota globale', async (c) => {
    await clean(c);
    const ip = '10.41.0.1';
    await post(c, 'primo', SMALL(), { ip });
    await post(c, 'secondo', SMALL(), { ip });
    await post(c, 'terzo: 429 (2 each day)', SMALL(), { ip });
    await post(c, 'malformato: 429', '{', { ip });
    await post(c, 'altro IP', SMALL());
    await post(c, 'primo IP di nuovo, quota globale ormai a 3: 507 prima del 429', SMALL(), { ip });
  });

  add('quota/ordine-controlli', 'quota', 'con la giornata piena il 507 vince sul 429 e non consuma la quota dell\'IP; il 507 non porta header RateLimit', async (c) => {
    await clean(c);
    const ip = '10.41.0.9';
    await post(c, 'a', SMALL());
    await post(c, 'b', SMALL());
    await post(c, 'c', SMALL());
    await post(c, '507 dal solito IP', SMALL(), { ip });
    await post(c, '507 di nuovo', SMALL(), { ip });
    await c.reboot({ reset: true, label: 'azzera' });
    await post(c, 'IP mai visto: la sua quota e\' intatta', SMALL(), { ip });
    await post(c, 'secondo', SMALL(), { ip });
    await post(c, 'terzo: 429 (2 each day), non 507', SMALL(), { ip });
  });

  add('quota/retry-after-mezzanotte', 'quota', 'Retry-After del 507 giornaliero = secondi alla mezzanotte UTC', async (c) => {
    await clean(c);
    for (let i = 0; i < 3; i++) await post(c, `report ${i + 1}`, SMALL());
    const r = await post(c, '507', SMALL());
    const ra = Number(r.get('retry-after'));
    const expect = Math.ceil((c.midnight + DAY - Date.now()) / 1000);
    c.note('Retry-After coerente con la mezzanotte UTC (tolleranza 3 s)', { ok: Math.abs(ra - expect) <= 3 });
  });

  return out;
}
