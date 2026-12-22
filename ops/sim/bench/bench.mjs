#!/usr/bin/env node
// Banco prima di una release. Due parti sullo stesso js/app.js reale:
//   fuzz     sequenze arbitrarie di azioni, cavi staccati, ricariche, due
//            controller, controller guasti: gli invarianti dopo ogni passo
//   visite   persone verosimili: stessi invarianti, più i risultati aggregati
// Uso:
//   npm run bench                      circa un minuto, 2 processi, semi fissi
//   npm run bench -- --seconds 600     più a lungo (stessi semi, poi i successivi)
//   npm run bench -- --fuzz 2000 --visits 2000 --seconds 3600 --seed 100000
//   npm run bench -- --replay 1234     ripete un seme del fuzz passo per passo
//   npm run bench -- --visit 1234      idem per una visita
// Un seme che rompe una regola si stampa già ridotto, con il comando per
// ripeterlo. Esito 1 se c'è almeno una violazione. Risultati model-verified.
import { parseArgs } from './fidelity.mjs';
import { METRICS, estimate } from './metrics.mjs';
import { runPool } from './pool.mjs';
import { fuzzProfile, planFor, runPlan, shrink } from './fuzz.mjs';
import { runVisit } from './visit.mjs';

const o = parseArgs(process.argv.slice(2));
const seed = Number(o.seed ?? 1), seconds = Number(o.seconds ?? 60);
const print = line => console.log(`  ${line}`);

if (o.replay) {
  const plan = o.plan ? JSON.parse(o.plan) : planFor(Number(o.replay));
  console.log(`fuzz seed ${plan.seed}: ${JSON.stringify(fuzzProfile(plan.seed, plan.wild))}`);
  const r = await runPlan(plan, { trace: print });
  console.log(r.violations.length ? r.violations : 'no violations');
  process.exit(r.violations.length ? 1 : 0);
}
if (o.visit) {
  const r = await runVisit(Number(o.visit), { trace: print });
  console.log(r.violations.length ? r.violations : 'no violations');
  process.exit(r.violations.length ? 1 : 0);
}

const range = (from, n) => Array.from({ length: n }, (_, i) => from + i);
const t0 = Date.now(), elapsed = () => ((Date.now() - t0) / 1000).toFixed(0);
const half = seconds * 500;
const fuzz = await runPool({ job: 'fuzz', seeds: range(seed, Number(o.fuzz ?? 100_000)), budgetMs: half });
const visits = await runPool({ job: 'visit', seeds: range(seed, Number(o.visits ?? 100_000)), budgetMs: half });

const steps = fuzz.reduce((s, r) => s + r.steps.length, 0) + visits.reduce((s, r) => s + r.steps.length, 0);
const hours = [...fuzz, ...visits].reduce((s, r) => s + r.simMs, 0) / 3.6e6;
console.log(`[model-verified] ${fuzz.length} fuzz plans (seeds ${seed}–${seed + fuzz.length - 1}) and ${visits.length} visits (seeds ${seed}–${seed + visits.length - 1}): ${steps} steps, ${hours.toFixed(1)} h of controller time, ${[...fuzz, ...visits].reduce((s, r) => s + r.checked, 0)} commands checked, ${elapsed()} s`);
if (fuzz.length < 20 || visits.length < 20) console.log('  few runs: the machine was busy, raise --seconds');

const real = visits.flatMap(r => r.pages).filter(p => p.length);
for (const name of ['centered (of all runs)', 'preflight blocked', 'applied: ends within 1 step', 'catastrophic', 'finished', 'complete', 'saved']) {
  const m = METRICS.find(x => x.name === name), e = estimate(real, m);
  console.log(`  ${(`${m.group}: ${name}`).padEnd(38)} ${(100 * e.value).toFixed(1)}% [${e.ci.map(x => (100 * x).toFixed(1)).join('–')}]  n ${e.n}`);
}

const bad = [...fuzz.map(r => ['fuzz', r]), ...visits.map(r => ['visit', r])].filter(([, r]) => r.violations.length);
if (!bad.length) { console.log('  no invariant broken'); process.exit(0); }
const byRule = new Map();
for (const [kind, r] of bad) for (const v of r.violations) {
  if (!byRule.has(v.rule)) byRule.set(v.rule, []);
  byRule.get(v.rule).push({ kind, seed: r.seed, detail: v.detail });
}
for (const [rule, list] of byRule) {
  console.log(`\nBROKEN ${rule}: ${list.length}× — seeds ${[...new Set(list.map(x => `${x.kind} ${x.seed}`))].slice(0, 8).join(', ')}\n  ${list[0].detail}`);
  const f = list.find(x => x.kind === 'fuzz');
  if (f) {
    const plan = await shrink(planFor(f.seed), rule);
    console.log(`  shrunk to ${plan.steps.length} steps: npm run bench -- --replay ${f.seed} --plan '${JSON.stringify(plan)}'`);
  } else console.log(`  npm run bench -- --visit ${list[0].seed}`);
}
process.exitCode = 1;
