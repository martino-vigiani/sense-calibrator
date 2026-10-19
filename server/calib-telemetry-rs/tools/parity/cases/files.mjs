// Stato iniziale su disco: pulizia all'avvio, file estranei, variabili d'ambiente numeriche, errori del filesystem.
import fs from 'node:fs';
import { def, V1, V2E, V2D } from './util.mjs';
import { validSession, eventValid, diagValid } from '../lib/payloads.mjs';

const N = { norm: ['code'] };
const isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0;

export function cases() {
  const out = [];
  const add = (...a) => out.push(def(...a));
  const post = (c, label, body, opts = {}) => c.post(label, V2D, body, { ...N, ...opts });
  const health = (c, label) => c.get(label, '/health', {}, { norm: ['uptime'] });

  add('seeded/avvio', 'seeded', 'all\'avvio: report oltre 180 giorni cancellati (anche 644), file estranei/symlink/sottocartelle intatti, cartella 0755 -> 0700 al primo salvataggio', async (c) => {
    await health(c, '/health dopo la scansione di avvio');
    await post(c, 'primo report: la cartella 0755 diventa 0700', diagValid(1));
    await health(c, '/health dopo il report');
    c.note('modo della cartella', { mode: (fs.statSync(c.sb.diagDir).mode & 0o777).toString(8) });
    await c.reboot({ label: 'secondo avvio: niente da cancellare' });
    await health(c, '/health dopo il secondo avvio');
  });

  add('seeded/giorno-ricostruito-da-mtime', 'seeded', 'la scansione conta come "di oggi" i file con mtime >= mezzanotte UTC (compreso il symlink)', async (c) => {
    c.sb.seedReport('SC-MMMMMMMM.json', { daysAgo: 0, bytes: 100 });
    c.sb.seedReport('SC-NNNNNNNN.json', { ageMs: 1000, bytes: 100 });
    c.sb.seedReport('SC-PPPPPPPP.json', { daysAgo: 1, bytes: 100 });
    await c.reboot({ label: 'riavvio' });
    await health(c, '/health');
  });

  add('seededdir/avvio', 'seededdir', 'una directory vecchia chiamata come un report: unlink fallisce e la scansione si ferma (totali a zero, errore nel log)', async (c) => {
    await health(c, '/health dopo l\'avvio (scansione interrotta)');
    await post(c, 'report: parte lo stesso', diagValid(1));
    await health(c, '/health dopo il report');
    await c.reboot({ label: 'riavvio' });
    await health(c, '/health dopo il riavvio');
  }, { severity: 'bassa' });

  add('envnum/numeri-esotici', 'envnum', 'DIAG_*: " 4 ", "0x2", "1e1", "1e6", "1048576.9" sono numeri validi per Number() di JS', async (c) => {
    const ip = '10.60.0.1';
    await post(c, 'IP fisso 1', diagValid(1), { ip });
    await post(c, 'IP fisso 2', diagValid(1), { ip });
    await post(c, 'IP fisso 3: 429, tetto per IP = 0x2 = 2', diagValid(1), { ip });
    await post(c, 'altro IP: terzo del giorno', diagValid(1));
    await post(c, 'altro IP: quarto del giorno (limite " 4 ")', diagValid(1));
    await post(c, 'quinto: 507 daily capacity', diagValid(1));
    await c.reboot({ reset: true, seed: (sb) => { for (let i = 0; i < 8; i++) sb.seedReport(`SC-AAAAAAA${'ABCDEFGH'[i]}.json`, { daysAgo: 5 + i, bytes: 20 }); }, label: 'riavvio con 8 file (MAX_FILES=1e1=10: 80%)' });
    await post(c, 'nono file: gia\' sopra l\'80%', diagValid(1));
    await post(c, 'decimo file', diagValid(1));
    await post(c, 'undicesimo: 507 tetto di 10 file', diagValid(1));
  }, { severity: 'bassa' });

  add('envbad/numeri-non-validi', 'envbad', 'DIAG_*: "abc", "0", "", "-" ricadono sui default; DIAG_DIR_LIMIT=Infinity e\' valido (tetto infinito)', async (c) => {
    const ip = '10.61.0.1';
    for (let i = 1; i <= 4; i++) await post(c, `stesso IP, report ${i} (default 3/ora, 6/giorno)`, diagValid(1), { ip });
    c.sb.write('diag/SC-AAAAAAAA.json', '');
    c.sb.truncate('diag/SC-AAAAAAAA.json', 250 * 1024 * 1024);
    c.sb.utimes('diag/SC-AAAAAAAA.json', -3);
    await c.reboot({ label: 'riavvio con un file sparso da 250 MB (oltre i 200 MB di default)' });
    await post(c, 'con DIR_LIMIT=Infinity il tetto non esiste: 201', diagValid(1));
    await health(c, '/health');
  }, { severity: 'bassa' });

  add('fserr/data-e-un-file', 'fserr', 'data/ e\' un file regolare: 500 su v1, v2, report; /health conta 0 e logga', async (c) => {
    if (isRoot()) { c.note('saltato', 'esecuzione come root: i permessi non si applicano'); return; }
    c.sb.mkdir('data', 0o755);
    fs.renameSync(c.sb.data, `${c.sb.data}.bak`);
    fs.writeFileSync(c.sb.data, 'x');
    try {
      await c.post('v1 con data/ file', V1, validSession());
      await c.post('v2 con data/ file', V2E, eventValid('flash ok'));
      await post(c, 'report con data/ file', diagValid(1));
      await health(c, '/health');
    } finally {
      fs.rmSync(c.sb.data, { force: true });
      fs.renameSync(`${c.sb.data}.bak`, c.sb.data);
    }
    await c.post('v1 dopo il ripristino', V1, validSession());
  }, { logMode: 'loose' });

  add('fserr/sessions-e-directory', 'fserr', 'sessions.jsonl e\' una directory: stat ok, append fallisce (500); /health logga e conta 0', async (c) => {
    c.sb.mkdir('sessions.jsonl', 0o755);
    await c.post('v1 con sessions.jsonl directory', V1, validSession());
    await health(c, '/health');
    c.sb.rm('sessions');
    c.sb.mkdir('events-v2.jsonl', 0o755);
    await c.post('v2 con events-v2.jsonl directory', V2E, eventValid('flash ok'));
    await health(c, '/health');
    c.sb.rm('events');
  }, { logMode: 'loose' });

  add('fserr/cartella-sola-lettura', 'fserr', 'data/ in sola lettura (0555) senza file: append fallisce (500); con file gia\' presente l\'append riesce', async (c) => {
    if (isRoot()) { c.note('saltato', 'esecuzione come root'); return; }
    c.sb.mkdir('data', 0o755);
    c.sb.chmod('data', 0o555);
    try {
      await c.post('v1 senza file in cartella read-only', V1, validSession());
      await c.post('v2 senza file in cartella read-only', V2E, eventValid('flash ok'));
    } finally { c.sb.chmod('data', 0o755); }
    c.sb.write('sessions', '');
    c.sb.chmod('data', 0o555);
    try {
      await c.post('v1 con file esistente scrivibile in cartella read-only', V1, validSession());
    } finally { c.sb.chmod('data', 0o755); }
    c.sb.chmod('sessions', 0o444);
    await c.post('v1 con file 0444', V1, validSession());
    c.sb.chmod('sessions', 0o644);
  }, { logMode: 'loose' });

  add('fserr/diag-e-un-file', 'fserr', 'diagnostics e\' un file regolare: il salvataggio fallisce (500) e il processo resta vivo', async (c) => {
    if (isRoot()) { c.note('saltato', 'esecuzione come root'); return; }
    c.sb.mkdir('data', 0o755);
    fs.writeFileSync(c.sb.diagDir, 'x');
    await post(c, 'report con diagnostics file', diagValid(1));
    await health(c, '/health');
    fs.rmSync(c.sb.diagDir, { force: true });
    await post(c, 'dopo la rimozione: 201', diagValid(1));
  }, { logMode: 'loose' });

  add('files/modifiche-esterne-jsonl', 'prod', 'sessions/events modificati da fuori mentre il server gira (rotazione, cancellazione, troncamento, righe aggiunte, permessi): append e /health come Node', async (c) => {
    const P = (label, url, body) => c.post(label, url, body);
    const roundtrip = async (tag) => {
      await P(`${tag}: sessione`, V1, validSession());
      await P(`${tag}: evento`, V2E, eventValid('flash ok'));
      await health(c, `${tag}: /health`);
    };
    await roundtrip('inizio');
    await roundtrip('seconda');
    fs.renameSync(c.sb.sessions, `${c.sb.sessions}.1`);
    fs.renameSync(c.sb.events, `${c.sb.events}.1`);
    await health(c, 'dopo la rotazione: file assenti');
    await roundtrip('dopo la rotazione');
    c.note('file ruotati intatti', { s: fs.readFileSync(`${c.sb.sessions}.1`, 'utf8').split('\n').length, e: fs.readFileSync(`${c.sb.events}.1`, 'utf8').split('\n').length });
    fs.rmSync(`${c.sb.sessions}.1`); fs.rmSync(`${c.sb.events}.1`);
    fs.rmSync(c.sb.sessions); fs.rmSync(c.sb.events);
    await roundtrip('dopo la cancellazione');
    fs.appendFileSync(c.sb.sessions, '{"esterna":1}\n   \n');
    fs.appendFileSync(c.sb.events, '{"senza a capo":1}');
    await health(c, 'dopo righe aggiunte da fuori');
    await roundtrip('dopo righe esterne (una si attacca alla riga senza a capo)');
    fs.truncateSync(c.sb.sessions, 0);
    await roundtrip('dopo il troncamento');
    if (!isRoot()) {
      fs.chmodSync(c.sb.events, 0o444);
      await P('evento con events-v2.jsonl in sola lettura: 500', V2E, eventValid('flash ok'));
      await health(c, '/health con il file in sola lettura');
      fs.chmodSync(c.sb.events, 0o664);
      await roundtrip('permessi ripristinati');
    }
  }, { logMode: 'loose' });

  return out;
}
