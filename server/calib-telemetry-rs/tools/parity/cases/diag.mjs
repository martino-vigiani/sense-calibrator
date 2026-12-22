// POST /api/calib/v2/diagnostics: contratto, file su disco, permessi, privacy, quota oraria.
import fs from 'node:fs';
import path from 'node:path';
import { def, V1, V2D, V2E } from './util.mjs';
import { SPEC_DIR } from '../lib/sandbox.mjs';
import { DIAG_FIXTURES, diagValid, eventValid, largestReport, eventMutants, validSession, recordBytes } from '../lib/payloads.mjs';

const DIAG_SCHEMA = JSON.parse(fs.readFileSync(path.join(SPEC_DIR, 'contract', 'diagnostics-v1.schema.json'), 'utf8'));
const EVENT_SCHEMA = JSON.parse(fs.readFileSync(path.join(SPEC_DIR, 'contract', 'events-v2.schema.json'), 'utf8'));
const j = JSON.stringify;
const N = { norm: ['code'] };

export function cases() {
  const out = [];
  const add = (...a) => out.push(def(...a));
  const post = (c, label, body, opts = {}) => c.post(label, V2D, body, { ...N, ...opts });

  add('diag/fixture-valide', 'prod', 'ogni fixture valida: 201 { code }, file 600 in cartella 700, mtime/atime a mezzanotte UTC', async (c) => {
    for (const { name, report } of DIAG_FIXTURES.valid) await post(c, name, report);
  });

  add('diag/fixture-invalide', 'prod', 'ogni fixture invalida: stesso detail, nessun file', async (c) => {
    for (const { name, report } of DIAG_FIXTURES.invalid) await post(c, name, report);
  });

  add('diag/report-piu-grande', 'prod', 'il report piu\' grande che la pagina produce (registratore reale): 201 e contenuto identico', async (c) => {
    const largest = await largestReport();
    const body = j(largest);
    c.note('dimensione', { bytes: Buffer.byteLength(body) });
    await post(c, 'report piu\' grande', body);
  });

  add('diag/cartella-permessi', 'prod', 'cartella esistente 0755/0500/0000/0777 viene riportata a 0700 a ogni salvataggio', async (c) => {
    await post(c, 'primo report (crea la cartella)', diagValid(1));
    for (const mode of [0o755, 0o777, 0o500, 0o000, 0o711]) {
      c.sb.chmod('diag', mode);
      await post(c, `cartella a ${mode.toString(8).padStart(3, '0')} prima del salvataggio`, diagValid(1));
      c.note(`modo dopo ${mode.toString(8).padStart(3, '0')}`, { mode: (fs.statSync(c.sb.diagDir).mode & 0o777).toString(8) });
    }
  });

  add('diag/privacy', 'prod', 'IP, User-Agent, Referer, Origin e header non finiscono nel file; solo receivedDay (data)', async (c) => {
    const needles = ['203.0.113.88', 'SecretBrowser', 'example.test', 'github.io', 'receivedAt', 'X-Forwarded-For', 'Mozilla'];
    await post(c, 'report con header curiosi', diagValid(0), {
      ip: '203.0.113.88',
      headers: [['Content-Type', 'application/json'], ['User-Agent', 'Mozilla/5.0 SecretBrowser/9.9'], ['Referer', 'https://example.test/page'], ['Origin', 'https://martino-vigiani.github.io'], ['Cookie', 'a=b'], ['Authorization', 'Bearer x']],
    });
    c.note('aghi trovati nei file (devono essere tutti false)', c.diagContains(needles));
  });

  add('diag/rate-limit-orario', 'prod', 'quota 3 report/ora per IP: 4o = 429, malformato = 429, altro IP passa, eventi v2 dallo stesso IP passano', async (c) => {
    const ip = c.freshIp();
    for (let i = 1; i <= 4; i++) await post(c, `report ${i}`, diagValid(1), { ip });
    await post(c, 'malformato dopo la quota: 429', '{', { ip });
    await post(c, '415 dopo la quota: 429', diagValid(1), { ip, headers: [['Content-Type', 'text/plain']] });
    await post(c, 'altro IP', diagValid(1));
    await c.post('evento v2 dallo stesso IP: bucket separato', V2E, eventValid('flash ok'), { ip });
    await c.post('sessione v1 dallo stesso IP', V1, validSession(), { ip });
  });

  add('diag/calib-annidato-quick', 'diagwide', 'evento calib annidato invalido: detail con prefisso $.events[i].event (mutazioni dell\'evento quick)', async (c) => {
    const rep = diagValid(0);
    const idx = rep.events.findIndex((e) => e.type === 'calib' && e.event.type === 'quick');
    for (const m of eventMutants(rep.events[idx].event, EVENT_SCHEMA)) {
      const inner = JSON.parse(JSON.stringify(rep));
      const text = j(inner).replace(j(rep.events[idx].event), m.text);
      await post(c, `events[${idx}].event: ${m.label}`, text);
    }
  });

  add('diag/calib-annidato-flash', 'diagwide', 'evento calib annidato: mutazioni dell\'evento flash e posizione dell\'errore (secondo evento calib)', async (c) => {
    const rep = diagValid(0);
    const idx = rep.events.findIndex((e) => e.type === 'calib' && e.event.type === 'flash');
    for (const m of eventMutants(rep.events[idx].event, EVENT_SCHEMA)) {
      const text = j(rep).replace(j(rep.events[idx].event), m.text);
      await post(c, `events[${idx}].event: ${m.label}`, text);
    }
    const broken = JSON.parse(j(rep));
    delete broken.events[idx].event.sid;
    delete broken.events[rep.events.findIndex((e) => e.type === 'calib')].event.seq;
    await post(c, 'due eventi calib rotti: si riporta il primo', broken);
    const notObj = JSON.parse(j(rep));
    notObj.events[idx].event = 'x';
    await post(c, 'event stringa', notObj);
    delete notObj.events[idx].event;
    await post(c, 'event mancante', notObj);
  });

  for (const [i, label] of [[1, 'vuoto'], [0, 'completo']]) {
    add(`diag/mutazioni-${label}`, 'diagwide', `mutazioni del report ${label}: togli/null/tipo/forme numeriche/bordi dello schema: stesso detail`, async (c) => {
      const base = diagValid(i);
      c.note('report', { bytes: Buffer.byteLength(j(base)) });
      for (const m of eventMutants(base, DIAG_SCHEMA)) await post(c, m.label, m.text);
    });
  }

  add('diag/health-conta', 'prod', '/health conta i report salvati dal processo (totali in memoria) e non rilegge la cartella', async (c) => {
    const health = () => c.get('GET /health', '/health', {}, { norm: ['uptime'] });
    await health();
    await post(c, 'report', diagValid(1));
    await health();
    await post(c, 'report invalido (non conta)', '{}');
    await post(c, 'altro report', diagValid(2));
    await health();
  });

  add('diag/tetto-200mb', 'diagwide', 'tetto della cartella a 200 MiB (default): file sparso da 200 MiB - record passa, +1 byte no (507 senza Retry-After)', async (c) => {
    const limit = 200 * 1024 * 1024;
    const s = recordBytes(diagValid(1), c.today);
    const filler = (size) => (sb) => {
      sb.write('diag/SC-ZZZZZZZZ.json', '');
      sb.truncate('diag/SC-ZZZZZZZZ.json', size);
      sb.utimes('diag/SC-ZZZZZZZZ.json', -3);
      sb.seeded.add('SC-ZZZZZZZZ.json');
    };
    await c.reboot({ reset: true, seed: filler(limit), label: 'riavvio con un file sparso da esattamente 200 MiB' });
    await post(c, 'cartella al tetto: 507', diagValid(1));
    await post(c, 'malformato con la cartella esattamente al tetto: 400 (il controllo prima del parse usa bytes=0)', '{');
    await c.reboot({ reset: true, seed: filler(limit - s), label: 'riavvio con 200 MiB - record' });
    await post(c, 'il record che porta la cartella a 200 MiB esatti: 201', diagValid(1));
    await c.reboot({ reset: true, seed: filler(limit - s + 1), label: 'riavvio con 200 MiB - record + 1' });
    await post(c, 'un byte oltre il tetto: 507', diagValid(1));
    await c.reboot({ reset: true, label: 'azzera' });
  }, { slow: true });

  add('diag/prima-scrittura-crea-cartelle', 'fresh', 'data/ assente: il primo report crea anche data/ (mkdir ricorsivo con modo 0700 su ogni livello)', async (c) => {
    c.sb.rm('data');
    c.note('prima', { data: c.sb.exists('data') });
    await post(c, 'primo report', diagValid(1));
    c.note('modi', { data: (fs.statSync(c.sb.data).mode & 0o777).toString(8), diag: (fs.statSync(c.sb.diagDir).mode & 0o777).toString(8) });
  });

  add('diag/dir-default', 'defaultdiag', 'senza DIAG_DIR la cartella e\' diagnostics/ accanto a DATA_V2_PATH', async (c) => {
    await post(c, 'report', diagValid(1));
    await c.post('evento v2 (stessa cartella dati)', V2E, eventValid('flash ok'));
    await c.get('GET /health', '/health', {}, { norm: ['uptime'] });
  });

  return out;
}
