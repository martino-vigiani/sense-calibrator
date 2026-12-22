// Lavoro su al massimo 2 processi (il Mac è senza ventole). Ogni figlio
// prende un seme alla volta; i risultati tornano in ordine di seme, quindi
// l'uscita non dipende da chi ha finito prima. Il tempo massimo ferma la
// consegna di semi nuovi: quanti ne sono stati fatti si stampa sempre.
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
export const MAX_WORKERS = 2;

export function runPool({ job, seeds, options = {}, workers = MAX_WORKERS, budgetMs = Infinity, onResult }) {
  const queue = [...seeds], results = new Map(), started = Date.now();
  const count = Math.min(MAX_WORKERS, Math.max(1, workers), queue.length || 1);
  return new Promise((resolve, reject) => {
    let alive = count;
    for (let i = 0; i < count; i++) {
      const child = fork(SELF, ['--bench-worker'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], execArgv: [] });
      let current = null;
      const next = () => {
        current = Date.now() - started < budgetMs ? queue.shift() ?? null : null;
        if (current === null) child.send({ stop: true }); else child.send({ job, seed: current, options });
      };
      child.on('message', m => {
        if (m.error) { child.kill(); reject(new Error(`seed ${current}: ${m.error}`)); return; }
        results.set(current, m.result);
        onResult?.(m.result, results.size);
        next();
      });
      child.on('exit', code => {
        if (code && current !== null) reject(new Error(`worker exited with ${code} at seed ${current}`));
        if (--alive === 0) resolve([...results.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v));
      });
      next();
    }
  });
}

const JOBS = {
  visit: async (seed, o) => (await import('./visit.mjs')).runVisit(seed, { ...o, P: await params(o) }),
  fuzz: async (seed, o) => {
    const { planFor, runPlan } = await import('./fuzz.mjs');
    const { violations, checked, outcomes, simMs } = await runPlan(planFor(seed), { P: await params(o) });
    return { seed, violations, checked, steps: outcomes, simMs };
  },
};
async function params(o) {
  const { BENCH_PARAMS } = await import('./params.mjs');
  return o.patch ? patchParams(BENCH_PARAMS, o.patch) : BENCH_PARAMS;
}
// Override parziale per confrontare varianti di modello: { 'user.flicks.mean': 9 }.
export function patchParams(P, patch) {
  const copy = structuredClone(P);
  for (const [path, value] of Object.entries(patch)) {
    const keys = path.split('.'), last = keys.pop();
    const at = keys.reduce((o, k) => o?.[k], copy);
    if (!at || !(last in at)) throw new Error(`unknown bench parameter ${path}`);
    at[last] = value;
  }
  return copy;
}

if (process.argv[2] === '--bench-worker' && process.send) {
  process.on('message', async m => {
    if (m.stop) { process.disconnect(); return; }
    try { process.send({ result: await JOBS[m.job](m.seed, m.options) }); } catch (e) { process.send({ error: String(e.stack ?? e) }); }
  });
}
