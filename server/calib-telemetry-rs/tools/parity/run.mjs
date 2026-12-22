#!/usr/bin/env node
// Banco di PARITA' Node / Rust per calib-telemetry.
//
// Avvia il servizio Node di riferimento (server/calib-telemetry/server.js) e un
// secondo server (Node di nuovo, oppure il binario Rust) con la STESSA
// configurazione di prova, in sandbox separate sotto $TMPDIR; manda a entrambi
// lo stesso catalogo di richieste e confronta risposte, stato su disco e log.
//
//   node tools/parity/run.mjs                      # Node (A) contro Node (B): deve dare tutto PASS
//   node tools/parity/run.mjs --rust <bin>         # Node (A) contro Rust (B)
//
// Vedi README.md. Exit 0 solo se tutti i casi sono PASS.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CaseCtx, sleep } from './lib/ctx.mjs';
import { compareViews } from './lib/normalize.mjs';
import { PROFILES, Sandbox, ServerProc, diskView, killAll, midnightMs, statDiag, todayUtc, SPEC_DIR, REPO_ROOT } from './lib/sandbox.mjs';
import { buildCatalog } from './cases/index.mjs';

// ---------------------------------------------------------------------------
// Argomenti
// ---------------------------------------------------------------------------

const HELP = `Uso: node tools/parity/run.mjs [opzioni]

  --rust <bin>        binario Rust da confrontare con Node (senza: Node contro Node)
  --only <regex>      solo i casi il cui id (o profilo) corrisponde
  --profile a,b       solo questi profili
  --list              elenca profili e casi ed esce
  --show <regex>      stampa la risposta normalizzata di A per i passi dei casi scelti
  -v                  dettagli anche per i casi PASS
  --logs              coda dei log del server B per i profili con DIFF
  --json <file>       scrive il risultato completo in JSON
  --keep              non cancella la cartella temporanea
  --tmp <dir>         base dei file temporanei (default: PARITY_TMP o $TMPDIR)
  --max-lines <n>     righe di differenza stampate per caso (default 14)
  --full              tutte le differenze
  --no-slow           salta i casi lenti (file da 50/200 MB, corpi da 512 KB)
`;

function parseArgs(argv) {
  const a = { rust: null, only: null, profiles: null, list: false, show: null, verbose: false, logs: false, json: null, keep: false, tmp: process.env.PARITY_TMP || os.tmpdir(), maxLines: 14, slow: true, help: false };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`manca il valore per ${k}`);
      return argv[++i];
    };
    switch (k) {
      case '--rust': a.rust = path.resolve(val()); break;
      case '--only': a.only = new RegExp(val()); break;
      case '--profile': a.profiles = val().split(','); break;
      case '--list': a.list = true; break;
      case '--show': a.show = new RegExp(val()); break;
      case '-v': case '--verbose': a.verbose = true; break;
      case '--logs': a.logs = true; break;
      case '--json': a.json = path.resolve(val()); break;
      case '--keep': a.keep = true; break;
      case '--tmp': a.tmp = path.resolve(val()); break;
      case '--max-lines': a.maxLines = Number(val()); break;
      case '--full': a.maxLines = Infinity; break;
      case '--no-slow': a.slow = false; break;
      case '-h': case '--help': a.help = true; break;
      default: throw new Error(`opzione sconosciuta: ${k}`);
    }
  }
  return a;
}

const tty = process.stdout.isTTY;
const paint = (c, s) => (tty ? `\x1b[${c}m${s}\x1b[0m` : s);
const green = (s) => paint('32', s);
const red = (s) => paint('31;1', s);
const yellow = (s) => paint('33', s);
const dim = (s) => paint('2', s);

function summarize(v) {
  if (v.note !== undefined) return `nota ${JSON.stringify(v.note).slice(0, 700)}`;
  if (v.noResponse !== undefined) return `NESSUNA RISPOSTA (${v.noResponse})`;
  const hs = Object.entries(v.headers).filter(([k]) => ['content-type', 'retry-after', 'access-control-allow-origin', 'allow', 'location', 'content-security-policy'].includes(k)).map(([k, x]) => `${k}=${x.join('|')}`);
  const rl = v.headers.ratelimit?.[0]?.replace('"calibration-', '"').replace(/;t=\d+/, '');
  let b = String(v.body);
  const pre = /<pre>([\s\S]*)<\/pre>/.exec(b);
  if (pre) b = `HTML<pre>${pre[1]}`;
  try { const o = JSON.parse(b); if (o && typeof o === 'object' && o.detail) b = `detail: ${o.detail}`; } catch { /* non JSON */ }
  return `${v.status}${rl ? ` {${rl}}` : ''}${hs.length ? ` [${hs.join(' ; ')}]` : ''}${b ? ` ${JSON.stringify(b.slice(0, 170))}` : ''}`;
}

// ---------------------------------------------------------------------------
// Una sessione: un profilo, un'implementazione
// ---------------------------------------------------------------------------

async function runSession({ args, run, profileName, label, kind, cases }) {
  const profile = PROFILES[profileName];
  const sb = new Sandbox(run.root, profileName, label);
  profile.seed?.(sb);
  const server = new ServerProc({ label, kind, rustBin: args.rust, sandbox: sb, profile });
  run.servers.add(server);
  const reps = [];
  for (const p of new Set([sb.root, fs.realpathSync(sb.root)])) reps.push([p, '<SB>']);
  reps.push([SPEC_DIR, '<SPEC>'], [REPO_ROOT, '<REPO>']);
  reps.sort((x, y) => y[0].length - x[0].length);

  const sess = { ipCounter: 0, codes: new Map(), initialDiag: statDiag(sb), deviazioni: !!args.rust, saltati: [] };
  const out = { steps: {}, errors: {}, log: '', saltati: sess.saltati };
  try {
    await server.start();
    let first = true;
    for (const def of cases) {
      if (server.exited) await server.start(); // un caso precedente l'ha fatto morire: si prosegue
      for (const f of ['sessions', 'events']) sb.rm(f);
      // Numerazione dei codici SC-… per caso: una differenza in un caso non
      // sposta i numeri di tutti i casi successivi.
      sess.codes = new Map();
      const ctx = new CaseCtx({ sess, def, server, sb });
      ctx.before = first && sess.initialDiag ? sess.initialDiag : statDiag(sb);
      const mark = first ? { out: 0, err: 0 } : server.mark();
      first = false;
      try {
        await Promise.race([def.run(ctx), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout del caso (180 s)')), 180000))]);
      } catch (e) {
        out.errors[def.id] = e.stack || String(e);
        ctx.steps.push({ label: 'ECCEZIONE nel banco', view: { note: String(e.message) } });
      }
      await sleep(25); // lascia arrivare i log dal pipe
      ctx.steps.push({ label: 'disco', view: { note: diskView(sb, ctx.before, ctx) } });
      const logs = server.logSince(mark, reps);
      if (def.logMode === 'loose') {
        // il testo degli errori di sistema (ENOTDIR: not a directory, stat '...') non e' replicabile: si confronta il resto della riga
        for (const k of Object.keys(logs)) logs[k] = logs[k].map((l) => l.replace(/(error:).*$/, '$1 <dettaglio>'));
      }
      ctx.steps.push({ label: 'log', view: { note: logs } });
      out.steps[def.id] = ctx.steps;
      if (server.exited) out.errors[def.id] ??= `il server e' terminato durante il caso (exit=${JSON.stringify(server.exit)})`;
    }
  } finally {
    out.log = `${server.out}\n--- stderr ---\n${server.err}`;
    await server.stop();
    run.servers.delete(server);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) { console.log(HELP); return 0; }
  if (args.rust && !fs.existsSync(args.rust)) { console.error(`binario Rust non trovato: ${args.rust}`); return 2; }
  if (!fs.existsSync(path.join(SPEC_DIR, 'server.js')) || !fs.existsSync(path.join(SPEC_DIR, 'node_modules'))) {
    console.error(`servizio Node non trovato o senza node_modules: ${SPEC_DIR}`);
    return 2;
  }
  if (Number(process.versions.node.split('.')[0]) < 22) { console.error('serve Node >= 22'); return 2; }

  let cases = await buildCatalog();
  if (!args.slow) cases = cases.filter((c) => !c.slow);
  if (args.only) cases = cases.filter((c) => args.only.test(c.id) || args.only.test(c.profile));
  if (args.profiles) cases = cases.filter((c) => args.profiles.includes(c.profile));
  const byProfile = new Map();
  for (const name of Object.keys(PROFILES)) byProfile.set(name, []);
  for (const c of cases) {
    if (!byProfile.has(c.profile)) throw new Error(`profilo sconosciuto "${c.profile}" nel caso ${c.id}`);
    byProfile.get(c.profile).push(c);
  }

  if (args.list) {
    for (const [name, list] of byProfile) {
      if (!list.length) continue;
      console.log(`\n[${name}] ${PROFILES[name].desc} (${list.length} casi)`);
      for (const c of list) console.log(`  ${c.id}${c.severity === 'bassa' ? ' [gravita bassa]' : ''}${c.slow ? ' (lento)' : ''}  ${dim(c.desc)}`);
    }
    console.log(`\nProfili: ${[...byProfile].filter(([, l]) => l.length).length}   Casi: ${cases.length}`);
    return 0;
  }

  // I valori dipendenti dal giorno UTC (receivedDay, mtime a mezzanotte, Retry-After della quota)
  // non reggono un cambio di giorno a meta' esecuzione: se mancano meno di 4 minuti, si aspetta.
  const toMidnight = midnightMs() + 86_400_000 - Date.now();
  if (toMidnight < 4 * 60_000) {
    console.log(`mancano ${Math.ceil(toMidnight / 1000)} s alla mezzanotte UTC: aspetto il cambio di giorno`);
    await sleep(toMidnight + 1500);
  }

  const candKind = args.rust ? 'rust' : 'node';
  const candLabel = args.rust ? 'rust' : 'node2';
  const root = fs.mkdtempSync(path.join(args.tmp, 'calib-parity-'));
  const run = { root, servers: new Set() };
  const cleanup = () => {
    killAll();
    if (!args.keep) fs.rmSync(root, { recursive: true, force: true });
  };
  process.on('SIGINT', () => { cleanup(); process.exit(130); });
  process.on('SIGTERM', () => { cleanup(); process.exit(143); });
  process.on('exit', cleanup);

  const t0 = Date.now();
  console.log(`Banco di parita': A = Node (riferimento) vs B = ${args.rust ? `Rust (${args.rust})` : 'Node (seconda istanza)'}`);
  console.log(`  casi: ${cases.length}   giorno UTC: ${todayUtc()}   cartella temporanea: ${root}`);

  const summary = { pass: 0, diff: 0, error: 0, steps: 0 };
  const saltati = [];
  const report = [];
  for (const [profileName, list] of byProfile) {
    if (!list.length) continue;
    console.log(`\n${dim('==')} profilo ${profileName}: ${PROFILES[profileName].desc} ${dim(`(${list.length} casi)`)}`);
    let A;
    let B;
    try {
      A = await runSession({ args, run, profileName, label: 'node', kind: 'node', cases: list });
      B = await runSession({ args, run, profileName, label: candLabel, kind: candKind, cases: list });
      saltati.push(...A.saltati);
    } catch (e) {
      console.log(red(`ERRORE di avvio nel profilo ${profileName}: ${e.message}`));
      summary.error += list.length;
      report.push({ profile: profileName, error: e.message });
      continue;
    }
    let profileDiff = false;
    for (const def of list) {
      const id = def.id;
      const sa = A.steps[id];
      const sb = B.steps[id];
      const lines = [];
      let status = 'PASS';
      for (const [side, o] of [['A', A], ['B', B]]) {
        if (o.errors[id]) {
          status = 'ERRORE';
          lines.push(`  errore lato ${side}: ${o.errors[id].split('\n').slice(0, 3).join(' / ')}`);
        }
      }
      if (!sa || !sb) {
        status = status === 'ERRORE' ? status : 'DIFF';
        lines.push(`  il caso non e' stato eseguito su ${!sa ? 'A' : 'B'}`);
      } else {
        const n = Math.max(sa.length, sb.length);
        summary.steps += n;
        const groups = new Map(); // differenza identica in piu' passi -> una sola descrizione
        for (let i = 0; i < n; i++) {
          const x = sa[i];
          const y = sb[i];
          if (!x || !y || x.label !== y.label) {
            status = status === 'ERRORE' ? status : 'DIFF';
            lines.push(`  passo ${i + 1}: sequenza diversa (A="${x?.label}" B="${y?.label}")`);
            continue;
          }
          const d = compareViews(x.view, y.view);
          if (d.length) {
            status = status === 'ERRORE' ? status : 'DIFF';
            const sig = d.join('\n');
            if (!groups.has(sig)) groups.set(sig, { d, labels: [] });
            groups.get(sig).labels.push(x.label);
          } else if (args.verbose) {
            lines.push(dim(`  [${x.label}] ok (${x.view.status ?? 'nota'})`));
          }
        }
        for (const { d, labels } of groups.values()) {
          const more = labels.length > 1 ? ` (uguale in altri ${labels.length - 1} passi: ${labels.slice(1, 4).join('; ')}${labels.length > 4 ? '; ...' : ''})` : '';
          lines.push(`  [${labels[0]}]${more}`);
          for (const l of d) lines.push(`    ${l.split('\n').join('\n    ')}`);
        }
      }
      if (args.show && args.show.test(id) && sa) {
        for (const st of sa) console.log(dim(`  >> ${id} :: ${st.label}: ${summarize(st.view)}`));
      }
      const sev = def.severity === 'bassa' ? dim(' [gravita bassa]') : '';
      if (status === 'PASS') {
        summary.pass++;
        console.log(`${green('PASS')}  ${id}${args.verbose ? dim(`  ${def.desc}`) : ''}`);
        if (args.verbose) for (const l of lines) console.log(l);
      } else {
        if (status === 'DIFF') summary.diff++; else summary.error++;
        profileDiff = true;
        console.log(`${red(status)}  ${id}${sev}  ${dim(def.desc)}`);
        const flat = lines.flatMap((l) => l.split('\n'));
        for (const l of flat.slice(0, args.maxLines)) console.log(l);
        if (flat.length > args.maxLines) console.log(dim(`  ... (+${flat.length - args.maxLines} righe, vedi --full o --json)`));
      }
      report.push({ profile: profileName, id, status, severity: def.severity ?? 'alta', steps: sa?.length ?? 0, details: lines });
    }
    if (profileDiff && args.logs) {
      console.log(dim(`--- coda log ${candLabel} (${profileName}) ---`));
      console.log(dim(B.log.split('\n').slice(-30).join('\n')));
    }
  }

  const total = summary.pass + summary.diff + summary.error;
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n${'-'.repeat(70)}`);
  console.log(`Totale ${total} casi, ${summary.steps} passi confrontati, ${secs} s: ${green(`${summary.pass} PASS`)}, ${summary.diff ? red(`${summary.diff} DIFF`) : '0 DIFF'}, ${summary.error ? red(`${summary.error} ERRORI`) : '0 ERRORI'}`);
  if (saltati.length) {
    console.log(dim(`Passi non eseguiti per deviazioni note (lib/deviazioni.mjs, DEVIAZIONI.md): ${saltati.length}${args.verbose ? '' : ' (elenco con -v)'}`));
    if (args.verbose) for (const x of saltati) console.log(dim(`  - ${x}`));
  }
  const bad = report.filter((r) => r.status && r.status !== 'PASS');
  if (bad.length) {
    console.log('\nCasi non PASS:');
    for (const r of bad) console.log(`  ${r.status}  ${r.id}${r.severity === 'bassa' ? ' [gravita bassa]' : ''}`);
  }
  if (args.json) fs.writeFileSync(args.json, JSON.stringify({ summary, seconds: Number(secs), deviazioniNote: saltati, report }, null, 2));
  if (args.keep) console.log(`cartella temporanea conservata: ${root}`);
  return summary.diff || summary.error ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(2);
  },
);
