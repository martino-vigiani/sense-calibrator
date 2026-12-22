#!/usr/bin/env node
// Dove il simulatore è ancora sbagliato? Confronta le visite simulate con la
// telemetria v2 reale (gitignored), stessa statistica sugli stessi eventi, con
// intervalli al 95%. Uso:
//   node ops/sim/bench/fidelity.mjs [--n 600] [--seed 1] [--set a.b=1] [--out DIR]
//   … --holdout   confronta anche con la finestra di verifica (stesse visite simulate)
// Divisione per tempo sul primo giorno di ogni visita: taratura 13 ott – 30 nov
// 2026 (build con l'attesa di 8 s), verifica dal 1 dic. La verifica si guarda a
// parametri fermi e non serve mai a cambiarli: chi la usa per tarare deve
// spostare in avanti le date. L'uscita contiene solo aggregati, ma sta
// comunque fuori dal repo (data/ è ignorata).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPool } from './pool.mjs';
import { METRICS, boardMetrics, compare, estimate, groupVisits } from './metrics.mjs';

export const WINDOWS = { fit: ['2026-10-13', '2026-11-30'], holdout: ['2026-12-01', '2026-12-19'] };
const MIN_APP = 20261013;

export function parseArgs(argv) {
  const o = { set: {} };
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--([\w-]+)$/);
    if (!m) continue;
    const v = argv[i + 1] === undefined || /^--/.test(argv[i + 1]) ? true : argv[++i];
    if (m[1] === 'set') { const [k, x] = String(v).split('='); o.set[k] = JSON.parse(x); } else o[m[1]] = v;
  }
  return o;
}
export function findData(dir) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const options = [dir, process.env.SENSE_TELEMETRY_DIR, path.join(here, '../../../data/telemetry'),
    // da un worktree in .claude/worktrees/<nome>: i dati stanno nel checkout principale
    path.join(here, '../../../../../../data/telemetry')].filter(x => typeof x === 'string');
  return options.find(d => fs.existsSync(path.join(d, 'events-v2.jsonl'))) ?? null;
}
export function loadReal(dir, window) {
  const all = fs.readFileSync(path.join(dir, 'events-v2.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const first = new Map();
  for (const e of all) if (!first.has(e.sid) || e.receivedDay < first.get(e.sid)) first.set(e.sid, e.receivedDay);
  const [from, to] = WINDOWS[window];
  return groupVisits(all.filter(e => first.get(e.sid) >= from && first.get(e.sid) <= to && e.app >= MIN_APP));
}
export const simVisits = results => results.flatMap(r => r.pages).filter(events => events.length);

export function fidelityRows(real, sim) {
  return [...METRICS, ...boardMetrics()].map(m => {
    const a = estimate(real, m), b = estimate(sim, m, { seed: 12 }), c = compare(a, b, m);
    return { group: m.group, board: m.board ?? '', name: m.name, role: m.role, pct: !!m.pct, tol: m.tol,
      real: a.value, realCi: a.ci, realN: a.n, sim: b.value, simCi: b.ci, simN: b.n, diff: c.diff, diffCi: c.ci, verdict: c.verdict };
  });
}
const num = (x, pct) => (Number.isFinite(x) ? (pct ? (100 * x).toFixed(1) : x >= 100 ? x.toFixed(0) : x.toFixed(2)) : '–');
export function table(rows) {
  const lines = [['metric', 'role', 'real [95%]', 'n', 'sim [95%]', 'n', 'verdict']];
  for (const r of rows) lines.push([`${r.group}${r.board ? ` ${r.board}` : ''}: ${r.name}${r.pct ? ' %' : ''}`, r.role,
    `${num(r.real, r.pct)} [${num(r.realCi[0], r.pct)}–${num(r.realCi[1], r.pct)}]`, String(r.realN),
    `${num(r.sim, r.pct)} [${num(r.simCi[0], r.pct)}–${num(r.simCi[1], r.pct)}]`, String(r.simN), r.verdict === 'wrong' ? 'WRONG' : r.verdict]);
  const w = lines[0].map((_, i) => Math.max(...lines.map(l => l[i].length)));
  return lines.map(l => l.map((c, i) => c.padEnd(w[i])).join('  ')).join('\n');
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const dir = findData(o.data);
  if (!dir) { console.error('events-v2.jsonl not found: run scripts/pull-telemetry.sh, or pass --data DIR / SENSE_TELEMETRY_DIR.'); process.exit(2); }
  const n = Number(o.n ?? 600), seed = Number(o.seed ?? 1);
  const t0 = Date.now();
  const results = await runPool({ job: 'visit', seeds: Array.from({ length: n }, (_, i) => seed + i), options: { era: o.era ?? 'v20261019', patch: o.set } });
  const sim = simVisits(results);
  for (const window of o.holdout ? ['fit', 'holdout'] : ['fit']) {
    const real = loadReal(dir, window);
    const rows = fidelityRows(real, sim);
    const main = rows.filter(r => !r.board), boards = rows.filter(r => r.board);
    const count = (list, verdict) => list.filter(r => r.verdict === verdict).length;
    const free = main.filter(r => r.role === 'free');
    const text = [`Bench fidelity, ${window} window ${WINDOWS[window].join(' – ')}: ${real.length} real visits, ${sim.length} simulated (${n} seeds from ${seed}), ${((Date.now() - t0) / 1000).toFixed(0)} s. Model-verified, not hardware.`,
      table(main), '', 'By board', table(boards), '',
      `wrong ${count(rows, 'wrong')}, ok ${count(rows, 'ok')}, unclear ${count(rows, 'unclear')} of ${rows.length}; free metrics, all boards together: wrong ${count(free, 'wrong')}, ok ${count(free, 'ok')}, unclear ${count(free, 'unclear')} of ${free.length}`].join('\n');
    console.log(`${text}\n`);
    if (o.out) { fs.mkdirSync(o.out, { recursive: true }); fs.writeFileSync(path.join(o.out, `fidelity-${window}.txt`), `${text}\n`); fs.writeFileSync(path.join(o.out, `fidelity-${window}.json`), JSON.stringify({ window, n, seed, set: o.set, rows }, null, 1)); }
  }
  const bad = results.flatMap(r => r.violations.map(v => ({ seed: r.seed, ...v })));
  if (bad.length) { console.log(`\nINVARIANT VIOLATIONS: ${JSON.stringify(bad.slice(0, 5))}`); process.exitCode = 1; }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
