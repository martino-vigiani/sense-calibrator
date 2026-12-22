// Statistiche degli eventi v2 uguali per i dati reali e per le visite simulate.
// Una visita è un caricamento di pagina (`sid`), non un controller: due visite
// dello stesso controller non si riconoscono, e gli intervalli (bootstrap a
// grappolo per visita) sono quindi un po' troppo stretti.
//
// Ogni metrica: values(visit) → numeri (0/1 per le quote), stat 'mean' o
// { q }, tol = differenza che non cambia una decisione. role:
//   'input'  la costante del modello è stata scritta guardando proprio questo
//   'tuned'  almeno una volta un parametro è stato cambiato guardando questo
//   'free'   nessun parametro è stato mosso per questo: è la prova più forte.
//            Era comunque visibile durante la taratura: la prova vera è la
//            finestra di verifica
import { rng } from './rand.mjs';

const of = type => v => v.filter(e => e.type === type);
const quick = of('quick'), guided = of('guided'), range = of('range'), save = of('save'), rest = of('rest'), landing = of('landing');
const worst = off => (off && off.every(Number.isFinite) ? Math.max(...off) : null);
const share = (list, pred) => list.map(e => (pred(e) ? 1 : 0));
const nums = list => list.filter(Number.isFinite);
const applied = e => e.committed && e.after;
const firstPass = v => { const e = quick(v).find(x => x.passAxes?.[0]); return e ? e.passAxes[0] : null; };
const startOf = v => { const e = v.find(x => ['quick', 'guided'].includes(x.type)); return e ? worst(e.before) : null; };
const axisShare = (si, ax, sgn) => v => { const a = firstPass(v); return a ? [sgn * a[si][ax] >= 4 ? 1 : 0] : []; };
const landSticks = v => landing(v).filter(e => e.sinceCalS !== null).slice(-1).flatMap(e => e.sticks.filter(s => s && s.count >= 5));
const op = v => v.filter(e => ['quick', 'guided', 'range'].includes(e.type));
const NEAR = 1.25;

const p = (group, name, role, values, tol = 0.05) => ({ group, name, role, values, stat: 'mean', tol, pct: true });
const q = (group, name, role, at, values, tol = 0.25) => ({ group, name, role, values, stat: { q: at }, tol, rel: true });

export const METRICS = [
  p('quick', 'centered (of all runs)', 'free', v => share(quick(v), e => e.outcome === 'centered')),
  p('quick', 'preflight blocked', 'tuned', v => share(quick(v), e => e.outcome === 'preflight')),
  p('quick', 'already centered', 'tuned', v => share(quick(v), e => e.outcome === 'already-centered')),
  p('quick', 'within 1 step', 'free', v => share(quick(v), e => e.outcome === 'within-1-step')),
  p('quick', 'residual-deterministic', 'free', v => share(quick(v), e => e.outcome === 'residual-deterministic'), 0.02),
  p('quick', 'stalled', 'tuned', v => share(quick(v), e => e.outcome === 'stalled'), 0.02),
  p('quick', 'worn', 'tuned', v => share(quick(v), e => e.outcome === 'worn'), 0.02),
  p('quick', 'worse than start / lost ground', 'free', v => share(quick(v), e => ['worse-than-start', 'lost-ground'].includes(e.outcome)), 0.02),
  p('quick', 'catastrophic', 'free', v => share(quick(v), e => e.outcome === 'catastrophic'), 0.01),
  p('quick', 'applied: ends at floor (<1.2)', 'free', v => share(quick(v).filter(applied), e => worst(e.after) < 1.2)),
  p('quick', 'applied: ends within 1 step', 'free', v => share(quick(v).filter(applied), e => worst(e.after) <= NEAR)),
  p('quick', 'applied: ends over 3.5%', 'tuned', v => share(quick(v).filter(applied), e => worst(e.after) >= 3.5), 0.03),
  p('quick', 'one pass is enough', 'free', v => share(quick(v).filter(e => e.passes?.length), e => e.passes.length === 1)),
  p('quick', 'pass k → k+1 unchanged', 'tuned', v => quick(v).flatMap(e => (e.passes ?? []).slice(1).map((x, i) => (x === null || e.passes[i] === null ? NaN : Math.abs(x - e.passes[i]) < 0.02 ? 1 : 0))).filter(Number.isFinite)),
  q('quick', 'duration s, p50', 'free', 0.5, v => nums(quick(v).filter(e => e.passes?.length).map(e => e.durS))),
  q('quick', 'duration s, p95', 'tuned', 0.95, v => nums(quick(v).filter(e => e.passes?.length).map(e => e.durS))),
  p('capture', 'first pass LX ≥ +2 LSB', 'input', axisShare(0, 0, 1), 0.02),
  p('capture', 'first pass LX ≤ −2 LSB', 'input', axisShare(0, 0, -1), 0.02),
  p('capture', 'first pass RX ≥ +2 LSB', 'input', axisShare(1, 0, 1), 0.02),
  p('capture', 'first pass LY, |·| ≥ 2 LSB', 'input', v => { const a = firstPass(v); return a ? [Math.abs(a[0][1]) >= 4 ? 1 : 0] : []; }, 0.02),
  p('capture', 'floor on byte 128, not 127 (LX)', 'input', v => { const a = firstPass(v); return a && Math.abs(a[0][0]) === 1 ? [a[0][0] === 1 ? 1 : 0] : []; }),
  p('guided', 'finished', 'tuned', v => share(guided(v), e => e.outcome === 'done')),
  p('guided', 'disconnected', 'tuned', v => share(guided(v), e => e.outcome === 'disconnected')),
  p('guided', 'unfinished at step 0', 'tuned', v => share(guided(v).filter(e => e.outcome !== 'done'), e => e.step === 0)),
  p('guided', 'unfinished at step 1', 'tuned', v => share(guided(v).filter(e => e.outcome !== 'done'), e => e.step === 1)),
  p('guided', 'no timeout', 'tuned', v => share(guided(v), e => e.timeouts === 0)),
  p('guided', 'looser check used', 'tuned', v => share(guided(v), e => e.escaped)),
  p('guided', 'finished from <8%', 'free', v => share(guided(v).filter(e => worst(e.before) < 8), e => e.outcome === 'done')),
  p('guided', 'finished from ≥15%', 'free', v => share(guided(v).filter(e => worst(e.before) >= 15), e => e.outcome === 'done')),
  p('guided', 'done from <8%: within 1 step', 'tuned', v => share(guided(v).filter(e => e.after && worst(e.before) < 8), e => worst(e.after) <= NEAR)),
  p('guided', 'done from <8%: over 3.5%', 'tuned', v => share(guided(v).filter(e => e.after && worst(e.before) < 8), e => worst(e.after) >= 3.5)),
  q('guided', 'duration s when done, p50', 'tuned', 0.5, v => nums(guided(v).filter(e => e.outcome === 'done').map(e => e.durS))),
  p('range', 'complete', 'tuned', v => share(range(v), e => e.outcome === 'complete')),
  p('range', 'incomplete', 'tuned', v => share(range(v), e => e.outcome === 'incomplete')),
  q('range', 'duration s when complete, p50', 'tuned', 0.5, v => nums(range(v).filter(e => e.outcome === 'complete').map(e => e.durS))),
  q('range', 'turns of the slower stick, p50', 'free', 0.5, v => nums(range(v).filter(e => e.outcome === 'complete' && e.turns).map(e => Math.min(...e.turns)))),
  p('save', 'saved', 'input', v => share(save(v), e => e.result === 'saved')),
  p('save', 'Write disabled at the end', 'tuned', v => share(save(v), e => e.lock === 'disabled'), 0.03),
  p('save', 'Write guarded at the end', 'tuned', v => share(save(v), e => e.lock === 'guarded'), 0.03),
  p('rest', 'window with a report gap', 'input', v => share(rest(v), e => e.gaps > 0), 0.03),
  q('rest', 'report interval ms, p50 of p95', 'input', 0.5, v => nums(rest(v).map(e => e.intervalMs[1]))),
  q('rest', 'report interval ms, p90 of max', 'tuned', 0.9, v => nums(rest(v).map(e => e.intervalMs[2])), 0.5),
  p('rest', 'silent stick (p95 noise 0)', 'tuned', v => rest(v).flatMap(e => e.sticks.map(s => (s.p95 === 0 ? 1 : 0)))),
  p('rest', 'noisy stick (p95 ≥ 2 LSB)', 'tuned', v => rest(v).flatMap(e => e.sticks.map(s => (s.p95 >= 2 ? 1 : 0))), 0.02),
  p('after', 'off center in a rest window', 'free', v => share(rest(v).filter(e => e.sinceCalS != null), e => worst(e.sticks.map(s => s.off)) > NEAR)),
  p('after', '… with no release recorded', 'tuned', v => share(rest(v).filter(e => e.sinceCalS != null && e.landings === 0), e => worst(e.sticks.map(s => s.off)) > NEAR)),
  p('after', '… with releases', 'free', v => share(rest(v).filter(e => e.sinceCalS != null && e.landings > 0), e => worst(e.sticks.map(s => s.off)) > NEAR)),
  q('landing', 'median distance LSB, p50', 'free', 0.5, v => landSticks(v).map(s => Math.hypot(...s.median) / 2)),
  q('landing', 'median distance LSB, p90', 'free', 0.9, v => landSticks(v).map(s => Math.hypot(...s.median) / 2)),
  q('landing', 'spread p50 LSB, p50', 'input', 0.5, v => landSticks(v).map(s => s.spread[0])),
  q('landing', 'spread p95 LSB, p50', 'input', 0.5, v => landSticks(v).map(s => s.spread[1])),
  q('landing', 'spread p95 LSB, p90', 'tuned', 0.9, v => landSticks(v).map(s => s.spread[1])),
  q('visit', 'first start offset %, p50', 'input', 0.5, v => nums([startOf(v)])),
  q('visit', 'first start offset %, p75', 'input', 0.75, v => nums([startOf(v)])),
  p('visit', 'first operation is Quick', 'input', v => (op(v)[0] ? [op(v)[0].type === 'quick' ? 1 : 0] : [])),
  q('visit', 'calibrations per visit, p50', 'free', 0.5, v => (op(v).length ? [op(v).length] : []), 0.5),
  q('visit', 'calibrations per visit, p90', 'free', 0.9, v => (op(v).length ? [op(v).length] : []), 0.3),
];

// Per scheda: solo ciò che ha abbastanza eventi per dire qualcosa.
export const BOARD_GROUPS = { '010/020': ['BDM-010', 'BDM-020'], '030': ['BDM-030'], '040': ['BDM-040'], '050': ['BDM-050'], '060': ['BDM-060R', 'BDM-060M', 'BDM-060X'] };
export const boardGroup = b => Object.keys(BOARD_GROUPS).find(k => BOARD_GROUPS[k].includes(b)) ?? null;
export const boardOf = v => v.find(e => e.board)?.board ?? null;
const BOARD_METRICS = ['centered (of all runs)', 'preflight blocked', 'applied: ends at floor (<1.2)', 'first pass LX ≥ +2 LSB', 'first pass LX ≤ −2 LSB', 'finished', 'spread p95 LSB, p50'];
export const boardMetrics = () => Object.keys(BOARD_GROUPS).flatMap(g => METRICS.filter(m => BOARD_METRICS.includes(m.name)).map(m => ({
  ...m, board: g, role: m.role === 'free' || m.group === 'capture' ? m.role : 'free',
  values: v => (boardGroup(boardOf(v)) === g ? m.values(v) : []),
})));

function statOf(chunks, stat) {
  if (stat === 'mean') {
    let s = 0, n = 0;
    for (const c of chunks) for (const x of c) { s += x; n++; }
    return n ? s / n : NaN;
  }
  const all = chunks.flat().sort((a, b) => a - b);
  return all.length ? all[Math.min(all.length - 1, Math.floor(stat.q * all.length))] : NaN;
}
export function estimate(visits, metric, { reps = 400, seed = 11 } = {}) {
  const chunks = visits.map(metric.values).filter(c => c.length);
  const r = rng(seed), draws = [];
  for (let b = 0; b < reps && chunks.length > 1; b++) {
    draws.push(statOf(chunks.map(() => chunks[Math.floor(r() * chunks.length)]), metric.stat));
  }
  draws.sort((a, b) => a - b);
  return { value: statOf(chunks, metric.stat), n: chunks.reduce((s, c) => s + c.length, 0), visits: chunks.length, draws,
    ci: draws.length ? [draws[Math.floor(0.025 * reps)], draws[Math.floor(0.975 * reps)]] : [NaN, NaN] };
}
// 'wrong'   l'intervallo della differenza sta tutto oltre la tolleranza o, se
//           la attraversa, la stima è oltre e lo zero è escluso
// 'ok'      l'intervallo sta tutto dentro la tolleranza
// 'unclear' i dati non bastano a dirlo
export function compare(real, sim, metric) {
  if (real.visits < 15 || sim.visits < 15) return { verdict: 'unclear', diff: NaN, ci: [NaN, NaN] };
  const scale = metric.rel ? Math.max(1e-9, Math.abs(real.value)) : 1;
  const r = rng(5), d = [];
  for (let i = 0; i < 2000; i++) d.push((sim.draws[Math.floor(r() * sim.draws.length)] - real.draws[Math.floor(r() * real.draws.length)]) / scale);
  d.sort((a, b) => a - b);
  const ci = [d[50], d[1949]], diff = (sim.value - real.value) / scale;
  const inside = ci[0] >= -metric.tol && ci[1] <= metric.tol, zero = ci[0] <= 0 && ci[1] >= 0;
  return { diff, ci, verdict: inside ? 'ok' : Math.abs(diff) > metric.tol && !zero ? 'wrong' : 'unclear' };
}

export function groupVisits(events) {
  const m = new Map();
  for (const e of events) { if (!m.has(e.sid)) m.set(e.sid, []); m.get(e.sid).push(e); }
  for (const v of m.values()) v.sort((a, b) => a.seq - b.seq);
  return [...m.values()];
}
