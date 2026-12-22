// Una visita verosimile: una persona arriva con un controller, segue o non
// segue le indicazioni, e se ne va. Le probabilità stanno in params.mjs. Gli
// eventi v2 che la pagina emette sono dello stesso tipo di quelli reali, così
// fidelity.mjs calcola le stesse statistiche sui due.
// `era`: la pagina gira sempre com'è nel repo. 'v20261019' fa scegliere sempre
// "Try Guided anyway": i dati ricevuti sono di prima che quella proposta
// esistesse, e la fedeltà si misura così. 'current' usa le assunzioni.
import { BENCH_PARAMS } from './params.mjs';
import { drawController } from './device.mjs';
import { World } from './world.mjs';
import { Invariants } from './invariants.mjs';
import * as act from './actions.mjs';
import { expo, logNormal, rng, subSeed, uni } from './rand.mjs';

const OPS = ['quick', 'guided', 'range'];

export function visitController(seed, P = BENCH_PARAMS, override) {
  return drawController(rng(subSeed(seed, 0, 'controller')), P, override);
}

export async function runVisit(seed, { P = BENCH_PARAMS, era = 'current', override, trace } = {}) {
  const inv = new Invariants();
  const profile = visitController(seed, P, override);
  const w = new World({ seed, profile, P, checks: inv });
  const r = rng(subSeed(seed, 0, 'person'));
  const U = P.user, G = U.guided;
  const p = x => r() < x;
  const steps = [];
  let error = null;

  const hand = () => ({ stick: r() < 0.5 ? 0 : 1, dur: logNormal(r, U.handMs, U.handSigma), amp: uni(r, U.handAmpLsb), moving: p(U.handMovingP) });
  const touches = ms => {
    const list = [];
    for (let t = expo(r, 1000 / U.touchPerS); t < ms; t += expo(r, 1000 / U.touchPerS)) {
      list.push({ at: t, stick: r() < 0.5 ? 0 : 1, dur: uni(r, U.touchMs), amp: uni(r, U.touchAmpLsb), moving: p(0.5) });
    }
    return list;
  };
  // Il cavo cede, o la persona stacca, a metà: prima volta in `ms` o mai.
  const cable = ms => { const t = expo(r, 60_000 / P.cable.perMin); return t < ms ? t : undefined; };
  const holder = p(U.holderP);
  const handy = () => p(holder ? U.holderHand : U.handAtStart);
  let holds = p(G.holdsP);
  const quickPlan = () => ({
    hand: handy() ? hand() : null, promptMs: p(U.promptP) ? U.promptMs + expo(r, 1500) : null,
    touches: touches(30_000), unplugAt: cable(30_000), follow: p(U.quickAnyway) ? 'anyway' : 'route', giveUpStall: p(0.3),
  });
  const rangePlan = () => ({
    turnMs: logNormal(r, U.range.turnMs, U.range.turnSigma), oneAtATime: p(U.range.oneAtATime), noticeMs: expo(r, U.range.noticeMs),
    reverse: !p(U.range.sloppyP), lateFlipMs: p(0.5) ? uni(r, [15_000, 45_000]) : undefined,
    finishAnyway: p(U.range.finishAnyway), patienceMs: expo(r, U.range.patienceMs), check: p(U.range.checkP), quitAt: p(U.range.quitP) ? uni(r, [3000, 60_000]) : cable(60_000), maxMs: 120_000, leadMs: uni(r, U.range.leadMs),
  });
  const guidedPlan = () => {
    const pace = logNormal(r, G.stepMs, G.stepSigma);
    return {
      hand: handy() ? { ...hand(), dur: uni(r, [500, 6000]) } : null, unplugAt: cable(120_000),
      nearAnyway: () => p(G.nearAnyway), farAnyway: () => p(G.farAnyway), quickInstead: () => era === 'current' && p(G.quickInstead),
      corner: () => ({ holdMs: holds ? uni(r, [6000, 16_000]) : uni(r, [300, 1200]), short: p(G.cornerShort), slow: p(G.slowReturnP), delayMs: logNormal(r, pace, 0.4) }),
      afterTimeout: (k, escape) => ((holds &&= p(G.holdsAgain)), p(G.quit) ? 'quit' : escape && p(G.escape) ? 'escape' : p(G.redo) ? 'redo' : 'press'),
      reactMs: logNormal(r, 3000, 0.6), quitBy: p(G.quitByStop) ? 'stop' : 'unplug', maxTries: 24,
    };
  };
  const run = kind => {
    const q = quickPlan(), g = guidedPlan(), ra = rangePlan();
    if (kind === 'quick') return act.quick(w, { ...q, guided: g, range: ra });
    if (kind === 'guided') return act.guided(w, { ...g, quick: q });
    return act.range(w, ra);
  };
  const firstOp = () => {
    const worst = Math.max(...w.dev.trueOff());
    const row = U.first.find(f => worst < f[0]) ?? U.first.at(-1);
    let u = r();
    for (let i = 0; i < 3; i++) { u -= row[i + 1]; if (u < 0) return OPS[i]; }
    return 'quick';
  };
  const nextOp = out => {
    const row = U.next[`${out.kind}:${out.outcome}`] ?? U.next[`${out.kind}:*`] ?? U.next['none:*'];
    let u = r();
    for (let i = 0; i < 3; i++) { u -= row[i]; if (u < 0) return OPS[i]; }
    return null;
  };
  // Pausa: legge, prova gli stick (rilasci), o li sfiora e li sposta.
  const idle = async (ms, { play = false } = {}) => {
    const until = w.now() + ms;
    if (play) {
      const n = 1 + Math.floor(expo(r, U.flicks.mean));
      for (let i = 0; i < n; i++) {
        await w.flick(r() < 0.55 ? 0 : 1, { peak: uni(r, U.flicks.peak), ms: uni(r, U.flicks.ms), ang: r() * 2 * Math.PI });
        await w.wait(expo(r, uni(r, U.flicks.everyMs)));
      }
    }
    while (w.now() < until) {
      const at = expo(r, 1000 / U.handling.perS);
      const left = until - w.now();
      if (at >= left) { await w.wait(left); break; }
      await w.wait(at);
      w.hold({ stick: r() < 0.5 ? 0 : 1, dur: uni(r, U.touchMs), amp: uni(r, U.handling.ampLsb) });
    }
  };
  const step = async (name, fn) => {
    inv.begin(w);
    const out = await fn();
    inv.end(w);
    steps.push(`${name}:${out?.outcome ?? 'ok'}`);
    trace?.(`${(w.now() / 1000).toFixed(1)}s ${name} -> ${out?.kind ?? ''} ${out?.outcome ?? 'ok'}`);
    return out ?? { kind: 'none', outcome: 'none' };
  };

  try {
    await w.load();
    await idle(5000 + logNormal(r, U.thinkMs, U.thinkSigma));
    let kind = firstOp();
    for (let k = 0; kind && k < U.maxOps; k++) {
      const op = kind;
      const out = await step(op, () => run(op));
      if (!w.dev.unplugged && w.can('btn-flash') && p(/guarded/.test(lockMode()) ? U.saveGuarded : U.saveAllowed)) {
        await idle(logNormal(r, U.saveMs, U.saveSigma));
        await step('flash', () => act.flash(w, { confirmGuarded: true }));
      }
      kind = out.outcome === 'unavailable' && p(0.6) ? null : nextOp(out);
      if (!kind) break;
      // La sessione rimasta aperta o il cavo staccato vanno risolti prima.
      if (w.dev.unplugged) { await w.wait(uni(r, [2000, 9000])); await step('replug', () => w.replug()); }
      if (w.dev.cal || w.dev.rangeOpen || w.h.$('btn-quick').disabled) {
        if (p(U.restartP)) await step('restart', async () => { await w.restart(); });
      }
      if (p(U.reloadP)) await step('reload', () => w.reload());
      await idle(logNormal(r, U.thinkMs, U.thinkSigma), { play: p(U.flicks.p) });
    }
    await idle(logNormal(r, U.thinkMs * 1.5, U.thinkSigma), { play: p(U.flicks.p) });
    inv.begin(w);
    if (p(U.endUnplug)) { w.unplug(); await w.wait(500); }
    inv.end(w);
    w.endPage('close');
  } catch (e) { error = e; }
  for (const d of w.devices) d.kill();
  if (error) inv.violations.push({ rule: 'exception', detail: String(error.stack ?? error).split('\n').slice(0, 3).join(' | '), t: Math.round(w.now()), step: inv.step });
  return {
    seed, board: profile.board, steps, simMs: w.now(), violations: inv.violations, checked: inv.checked,
    pages: w.pages.map(pg => pg.events.map(o => o.event)),
    truth: w.dev.trueOff(),
  };

  // Il testo che la persona vede: la pagina chiede conferma nel modale Write.
  function lockMode() { return w.text('banner-lock') ? 'guarded' : 'allowed'; }
}
