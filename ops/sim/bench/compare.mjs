#!/usr/bin/env node
// Prima e dopo una modifica all'algoritmo o ai passi della pagina: le stesse
// persone e gli stessi controller (stessi semi) sulla versione di --base e su
// quella del checkout. Uso:
//   npm run bench:compare -- --base main [--n 200] [--seed 1]
// La base si estrae con `git archive` in una cartella temporanea, con ops/sim
// di adesso sopra: cambia solo js/, index.html e l'harness che li carica.
// Dopo la prima scelta diversa le due visite divergono, quindi il confronto è
// per visita appaiata sul seme ma non passo per passo: intervalli onesti,
// ampi. Sotto a `fidelity.mjs` c'è scritto dove il modello sbaglia: una
// differenza su una metrica segnata WRONG lì non decide una release.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from './fidelity.mjs';
import { METRICS } from './metrics.mjs';
import { runPool } from './pool.mjs';
import { rng } from './rand.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const o = parseArgs(process.argv.slice(2));
if (typeof o.base !== 'string') { console.error('usage: compare.mjs --base <git ref> [--n 200] [--seed 1]'); process.exit(2); }
const n = Number(o.n ?? 200), seed = Number(o.seed ?? 1);
const seeds = Array.from({ length: n }, (_, i) => seed + i);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sense-bench-'));
let base, next;
try {
  const tar = path.join(dir, 'base.tar');
  execFileSync('git', ['-C', ROOT, 'archive', '-o', tar, o.base]);
  execFileSync('tar', ['-xf', tar, '-C', dir]);
  fs.rmSync(path.join(dir, 'ops/sim'), { recursive: true, force: true });
  fs.cpSync(path.join(ROOT, 'ops/sim'), path.join(dir, 'ops/sim'), { recursive: true });
  const old = await import(pathToFileURL(path.join(dir, 'ops/sim/bench/pool.mjs')).href);
  base = await old.runPool({ job: 'visit', seeds });
  next = await runPool({ job: 'visit', seeds });
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

// Oltre agli eventi, la verità del modello: dove riposano gli stick alla fine.
const truth = r => Math.max(...r.truth);
const extra = [
  { name: 'end of visit: true offset ≤1.25%', values: r => [truth(r) <= 1.25 ? 1 : 0] },
  { name: 'end of visit: true offset ≥15%', values: r => [truth(r) >= 15 ? 1 : 0] },
  { name: 'visits that break an invariant', values: r => [r.violations.length ? 1 : 0] },
];
const metrics = [...METRICS.filter(m => m.stat === 'mean' && ['quick', 'guided', 'range', 'save', 'after'].includes(m.group))
  .map(m => ({ name: `${m.group}: ${m.name}`, values: r => r.pages.flatMap(p => m.values(p)) })), ...extra];
const mean = (list, idx) => { let s = 0, k = 0; for (const i of idx) for (const x of list[i]) { s += x; k++; } return k ? s / k : NaN; };
console.log(`[model-verified] ${o.base} → checkout, ${n} paired visits, seeds ${seed}–${seed + n - 1}`);
const all = seeds.map((_, i) => i);
for (const m of metrics) {
  const a = base.map(m.values), b = next.map(m.values), r = rng(3), d = [];
  for (let k = 0; k < 500; k++) { const idx = all.map(() => Math.floor(r() * n)); d.push(mean(b, idx) - mean(a, idx)); }
  d.sort((x, y) => x - y);
  const [lo, hi] = [d[12], d[487]], pct = x => (Number.isFinite(x) ? (100 * x).toFixed(1) : '–');
  const mark = lo > 0 || hi < 0 ? '  <- changed' : '';
  console.log(`  ${m.name.padEnd(44)} ${pct(mean(a, all)).padStart(6)} → ${pct(mean(b, all)).padStart(6)}   Δ [${pct(lo)}, ${pct(hi)}]${mark}`);
}
