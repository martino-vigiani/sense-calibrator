// Visite arbitrarie: non persone verosimili ma sequenze qualunque di azioni,
// con cavi staccati a metà, pagine ricaricate, due controller, mani sugli
// stick e controller guasti, e gli invarianti dopo ogni passo. Tutto viene dal
// seme: `planFor(seed)` è un piano JSON, runPlan lo esegue, shrink lo riduce al
// minimo che fallisce ancora.
import { BENCH_PARAMS } from './params.mjs';
import { drawController } from './device.mjs';
import { World } from './world.mjs';
import { Invariants } from './invariants.mjs';
import * as act from './actions.mjs';
import { pick, rng, subSeed, uni } from './rand.mjs';

const STEPS = { quick: 5, guided: 4, range: 3, flash: 4, unplug: 1.5, replug: 2, restart: 2, reload: 1.5, fakePowerOff: 0.8, other: 0.8, flick: 1, wait: 0.7, disconnect: 0.5, connect: 0.8, reopen: 0.6 };

function hand(r) {
  return { stick: r() < 0.5 ? 0 : 1, dur: uni(r, [100, 12_000]), amp: r() < 0.3 ? 127 : uni(r, [5, 90]), moving: r() < 0.4, tail: uni(r, [40, 900]) };
}
function drawStep(r) {
  const op = pick(r, STEPS), s = { op };
  const unplugAt = r() < 0.22 ? Math.round(uni(r, [20, 14_000])) : undefined;
  if (op === 'quick') Object.assign(s, { unplugAt, hand: r() < 0.2 ? hand(r) : undefined, touches: r() < 0.3 ? [{ ...hand(r), at: Math.round(uni(r, [0, 9000])) }] : undefined, follow: r() < 0.5 ? 'route' : 'anyway', promptMs: r() < 0.5 ? 1500 : undefined, giveUpStall: r() < 0.3 });
  if (op === 'guided') Object.assign(s, { unplugAt, timeout: pick(r, { redo: 4, press: 2, escape: 2, quit: 2 }), quitBy: r() < 0.6 ? 'stop' : 'unplug', short: r() < 0.15 ? Math.floor(r() * 4) : undefined, slow: r() < 0.25, holdMs: r() < 0.3 ? Math.round(uni(r, [3000, 40_000])) : undefined, touch: r() < 0.25 ? { ...hand(r), after: Math.floor(r() * 4) } : undefined, quickInstead: r() < 0.3 });
  if (op === 'range') Object.assign(s, { quitAt: unplugAt, reverse: r() < 0.7, lateFlipMs: r() < 0.5 ? 20_000 : undefined, reach: r() < 0.2 ? uni(r, [0.3, 0.8]) : 1.15, turnMs: uni(r, [500, 1600]), check: r() < 0.5, cancelIntro: r() < 0.1, maxMs: 70_000 });
  if (op === 'flash') Object.assign(s, { unplugAt: r() < 0.15 ? Math.round(uni(r, [0, 60])) : undefined, confirmGuarded: r() < 0.8 });
  if (['quick', 'guided', 'range', 'flash'].includes(op)) s.ready = r() < 0.75;
  if (op === 'wait') s.ms = Math.round(uni(r, [500, 9000]));
  return JSON.parse(JSON.stringify(s));
}

// Le protezioni di CLAUDE.md servono dopo sequenze precise, che il caso puro
// trova di rado: qui si parte da una di queste, con in mezzo passi a caso.
// '~' è un modo di perdere la connessione, o niente.
const TRAPS = [
  ['squeeze'],                                      // pollice fermo sull'angolo, con la verifica larga
  ['commit', 'open', '~', 'flash'],                 // Write con una sessione aperta
  ['commit', 'open', 'fakePowerOff', 'quick', 'flash'],
  ['badRange', '~', 'commit', 'flash'],             // range incompleto ancora in RAM
  ['badRange', 'other', 'commit', 'other', 'commit', 'flash'],
  ['open', '~', 'commit', 'commit', 'flash'],
  ['commit', '~', 'commit', 'commit', 'flash'],
];
function drawTrap(r, kind) {
  // Uno stick già centrato non apre sessioni: prima lo si sposta.
  const knock = { op: 'knock', lsb: Math.round(uni(r, [5, 11])) };
  if (kind === 'commit') return [knock, { op: 'quick', ready: true, follow: 'anyway' }];
  if (kind === 'open') return [knock, r() < 0.5 ? { op: 'guided', ready: true, timeout: 'quit', quitBy: r() < 0.5 ? 'stop' : 'unplug', short: 0 } : { op: 'quick', ready: true, follow: 'anyway', unplugAt: Math.round(uni(r, [3500, 6500])) }];
  if (kind === 'squeeze') return [knock, { op: 'guided', ready: true, timeout: 'escape', holdMs: Math.round(uni(r, [20_000, 60_000])) }];
  if (kind === 'badRange') return [{ op: 'range', ready: true, reverse: false, turnMs: 900, maxMs: 70_000, quitAt: r() < 0.3 ? 9000 : undefined }];
  if (kind === '~') return r() < 0.2 ? [] : r() < 0.5 ? [{ op: 'unplug' }, { op: 'replug' }] : [{ op: 'reload' }];
  return [{ op: kind, ready: kind === 'quick' ? true : undefined }];
}

export function planFor(seed) {
  const r = rng(subSeed(seed, 0, 'plan'));
  const trap = r() < 0.5 ? TRAPS[Math.floor(r() * TRAPS.length)] : null;
  const steps = [];
  if (trap) for (const kind of trap) {
    if (r() < 0.15) steps.push(drawStep(r));
    steps.push(...drawTrap(r, kind));
  }
  const n = trap ? 1 : 4 + Math.floor(r() * 7);
  for (let i = 0; i < n; i++) steps.push(drawStep(r));
  return JSON.parse(JSON.stringify({ seed, wild: r() < 0.35, steps }));
}

// Controller della popolazione, a metà delle volte peggiorato oltre misura.
export function fuzzProfile(seed, wild, P = BENCH_PARAMS) {
  const r = rng(subSeed(seed, 0, 'controller'));
  const p = drawController(r, P);
  if (wild) {
    const s = p.sticks[r() < 0.5 ? 0 : 1];
    const kind = pick(r, { bigCapture: 2, leftX: 2, noise: 2, contact: 1, wideLanding: 2, creep: 1, noSerial: 1, refuses: 0.5, slowPage: 1 });
    if (kind === 'bigCapture') s.capture = [uni(r, [-60, 60]), uni(r, [-60, 60])];
    if (kind === 'leftX') { p.sticks[0].capture = [-uni(r, [5, 17]), 0]; p.sticks[1].capture = [0, 0]; p.sticks.forEach(x => { x.noise = 0.05; }); }
    if (kind === 'noise') s.noise = uni(r, [1, 9]);
    if (kind === 'contact') s.contact = { axis: 0, span: 4 };
    if (kind === 'wideLanding') s.landLsb = uni(r, [4, 14]);
    if (kind === 'creep') { s.creepLsb = uni(r, [6, 25]); s.creepMs = uni(r, [1000, 9000]); }
    if (kind === 'noSerial') p.serial = null;
    if (kind === 'refuses') { p.refuses = true; p.board = 'BDM-050'; }
    if (kind === 'slowPage') { p.lateMs = uni(r, [5, 25]); p.batch = 5; }
    p.wildKind = kind;
  }
  return p;
}

export async function runPlan(plan, { P = BENCH_PARAMS, trace, onEvents } = {}) {
  const inv = new Invariants();
  const w = new World({ seed: plan.seed, profile: fuzzProfile(plan.seed, plan.wild, P), P, checks: inv });
  const first = w.dev;
  let second = null;
  let error = null;
  const outcomes = [];
  try {
    await w.load();
    await w.wait(4500);
    for (const s of plan.steps) {
      inv.begin(w);
      const out = await doStep(s);
      inv.end(w);
      outcomes.push(`${s.op}:${out?.outcome ?? 'ok'}`);
      trace?.(`${(w.now() / 1000).toFixed(1)}s ${s.op} ${JSON.stringify(s)} -> ${out?.kind ?? ''} ${out?.outcome ?? 'ok'}`);
    }
    // Vita dopo tutto: spento e riacceso, il controller deve tornare usabile.
    inv.begin(w);
    if (w.openModal()) inv.fail(w, 'stuck-modal', w.openModal());
    await w.replug();
    await w.restart();
    w.powerOff();
    await w.wait(500);
    await w.replug();
    await confirmOff();
    if (!await w.press('btn-quick') || (await w.wait(300), w.openModal() !== 'modal-quick')) inv.fail(w, 'stuck-page', 'Quick does not open after a real power-off');
    else await w.press('btn-quick-cancel');
    await w.wait(300);
    inv.end(w);
    w.endPage('close');
  } catch (e) { error = e; }
  for (const d of w.devices) d.kill();
  onEvents?.(w.pages.map(p => p.events.map(o => o.event)));
  if (error) inv.violations.push({ rule: 'exception', detail: String(error.stack ?? error).split('\n').slice(0, 3).join(' | '), t: Math.round(w.now()), step: inv.step });
  return { violations: inv.violations, checked: inv.checked, outcomes, simMs: w.now() };

  async function confirmOff() {
    w.h.confirmAnswer = true;
    w.h.$('calib-outcome').dispatch('click', { target: { closest: () => ({ dataset: { outcomeAction: 'powered-off' } }) } });
    await w.wait(100);
  }
  async function doStep(s) {
    // Di solito chi vuole calibrare prima ricollega e, se serve, riavvia.
    if (s.ready) {
      await w.replug();
      if (w.can('btn-connect')) { await w.press('btn-connect'); await w.wait(600); }
      if (w.dev.cal || w.dev.rangeOpen) await w.restart();
    }
    if (s.op === 'quick') return act.quick(w, { ...s, guided: { afterTimeout: () => 'quit', quitBy: 'stop' }, range: { maxMs: 40_000 } });
    if (s.op === 'guided') {
      return act.guided(w, {
        unplugAt: s.unplugAt, quitBy: s.quitBy, maxTries: 9,
        nearAnyway: () => true, farAnyway: () => true, quickInstead: () => s.quickInstead,
        corner: i => ({ short: s.short === i, slow: s.slow, holdMs: s.holdMs, touch: s.touch?.after === i ? s.touch : undefined }),
        afterTimeout: k => (k >= 4 ? 'quit' : s.timeout === 'quit' && k < 2 ? 'press' : s.timeout),
      });
    }
    if (s.op === 'range') return act.range(w, s);
    if (s.op === 'flash') return act.flash(w, s);
    if (s.op === 'wait') return w.wait(s.ms);
    if (s.op === 'flick') return w.flick(0);
    if (s.op === 'knock') { w.dev.knock(s.lsb); return w.wait(5500); }
    if (s.op === 'unplug') { w.unplug(); return w.wait(300); }
    if (s.op === 'replug') return w.replug();
    if (s.op === 'restart') { await w.restart(); return undefined; }
    if (s.op === 'fakePowerOff') return confirmOff();
    if (s.op === 'reload') return w.reload();
    if (s.op === 'disconnect') { w.h.confirmAnswer = true; await w.press('btn-disconnect'); return w.wait(300); }
    if (s.op === 'connect') { await w.press('btn-connect'); return w.wait(800); }
    if (s.op === 'reopen') { w.setHidden?.(true); w.h.setHidden(true); await w.wait(1500); w.h.setHidden(false); return w.wait(300); }
    if (s.op === 'other') {
      // Un altro controller al posto di questo, poi (con un altro passo) si torna.
      w.unplug();
      await w.wait(200);
      if (!second) { second = w.useDevice(fuzzProfile(plan.seed + 1e6, false, P), plan.seed + 1e6); second.unplugged = true; inv.watch(w); }
      return w.replug(w.dev === first || !w.devices.includes(first) ? second : first);
    }
    return undefined;
  }
}

// Toglie passi e poi dettagli finché la stessa regola continua a rompersi.
export async function shrink(plan, rule, { budget = 60, P } = {}) {
  let best = plan, left = budget;
  const stillFails = async p => left-- > 0 && (await runPlan(p, { P })).violations.some(v => v.rule === rule);
  for (let again = true; again && left > 0;) {
    again = false;
    for (let i = best.steps.length - 1; i >= 0 && left > 0; i--) {
      const p = { ...best, steps: best.steps.filter((_, k) => k !== i) };
      if (await stillFails(p)) { best = p; again = true; }
    }
  }
  if (best.wild && await stillFails({ ...best, wild: false })) best = { ...best, wild: false };
  for (let i = 0; i < best.steps.length; i++) for (const key of Object.keys(best.steps[i])) {
    if (key === 'op' || left <= 0) continue;
    const { [key]: _, ...rest } = best.steps[i];
    const p = { ...best, steps: best.steps.map((s, k) => (k === i ? rest : s)) };
    if (await stillFails(p)) best = p;
  }
  return best;
}
