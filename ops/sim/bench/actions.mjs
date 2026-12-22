// Le azioni complete di una visita (Quick, Guided, Range, Write…), eseguite
// attraverso la pagina. Le scelte stanno in `u` (vedi user.mjs per la persona
// realistica, fuzz.mjs per quella arbitraria): qui solo come si fanno.
// Ogni azione ritorna { kind, outcome } letto dall'ultimo evento v2 della
// pagina, o 'none'/'unavailable' se nessun comando è partito.
import { uni, expo, logNormal, sign } from './rand.mjs';

const countEvents = w => w.outbox().filter(o => ['quick', 'guided', 'range'].includes(o.event.type)).length;
function outcomeSince(w, before, kind) {
  const list = w.h ? w.outbox().map(o => o.event).filter(e => ['quick', 'guided', 'range'].includes(e.type)) : [];
  const e = list.length > before ? list.at(-1) : null;
  if (!e) return { kind, outcome: 'none' };
  return { kind: e.type, outcome: e.outcome, event: e };
}

// Un cavo che cede durante `ms` previsti, o mai.
export function plannedUnplug(w, at) {
  if (at == null) return () => {};
  const id = w.clock.setTimeout(() => w.unplug(), at);
  return () => w.clock.clearTimeout(id);
}

// ------------------------------------------------------------------ Quick
// u: { hand: null | {stick, dur, amp, moving, tail}, promptMs, touches: [{at, …}],
//      unplugAt, follow: 'route'|'anyway', giveUpStall }
export async function quick(w, u = {}) {
  const n = countEvents(w);
  if (!await w.press('btn-quick')) return { kind: 'quick', outcome: 'unavailable' };
  await w.wait(300);
  if (w.openModal() !== 'modal-quick') return { kind: 'quick', outcome: 'unavailable' };
  const go = u.follow === 'anyway' && w.can('btn-quick-alt') ? 'btn-quick-alt' : 'btn-quick-go';
  return runQuickButton(w, u, go, n);
}
async function runQuickButton(w, u, go, n) {
  const handle = u.hand ? w.hold(u.hand) : null;
  const timers = (u.touches ?? []).map(t => w.clock.setTimeout(() => w.dev.unplugged || w.hold(t), t.at));
  const cancel = plannedUnplug(w, u.unplugAt);
  let promptedAt = null;
  await w.press(go, () => {
    if (w.openModal() !== 'modal-quick') return;
    if (/let go|release/i.test(w.text('quick-msg'))) {
      promptedAt ??= w.now();
      if (u.promptMs != null && w.now() - promptedAt >= u.promptMs) { handle?.release(); promptedAt = Infinity; }
    }
    if (u.giveUpStall && w.can('btn-quick-cancel')) w.h.click('btn-quick-cancel');
  });
  for (const id of timers) w.clock.clearTimeout(id);
  cancel();
  await w.wait(300);
  // Il bottone principale poteva portare a un'altra strada.
  if (w.openModal() === 'modal-wizard') return guidedBody(w, u.guided ?? {}, n);
  if (w.openModal() === 'modal-range') return rangeBody(w, u.range ?? {}, n);
  const out = outcomeSince(w, n, 'quick');
  if (w.openModal() === 'modal-quick') {
    out.routed = w.can('btn-quick-alt') ? w.label('btn-quick-go') : null;
    await w.press('btn-quick-cancel');
    await w.wait(300);
  }
  return out;
}

// ----------------------------------------------------------------- Guided
// u: { hand, quickInstead(), farAnyway(), nearAnyway(), corner(i) → {holdMs, short, slow, delayMs, touch},
//      afterTimeout(k) → 'redo'|'press'|'quit'|'escape', quitBy: 'stop'|'unplug', unplugAt, maxTries }
export async function guided(w, u = {}) {
  const n = countEvents(w);
  if (!await w.press('btn-wizard')) return { kind: 'guided', outcome: 'unavailable' };
  await w.wait(300);
  if (w.openModal() !== 'modal-wizard') return { kind: 'guided', outcome: 'unavailable' };
  return guidedBody(w, u, n);
}
async function guidedBody(w, u, n) {
  const cancelUnplug = plannedUnplug(w, u.unplugAt);
  const leave = async () => {
    cancelUnplug();
    await w.press('btn-wizard-cancel');
    await w.wait(300);
    // "Run Quick instead" chiude il wizard e apre Quick.
    if (w.openModal() === 'modal-quick') return runQuickButton(w, u.quick ?? {}, 'btn-quick-go', n);
    return outcomeSince(w, n, 'guided');
  };
  if (u.hand) w.hold(u.hand);
  const base = w.dev.sampleLog.length;
  const samples = () => w.dev.sampleLog.length - base;
  let tries = 0, needMove = true, timeouts = 0;
  const maxTries = u.maxTries ?? 16;
  while (w.openModal() === 'modal-wizard') {
    if (++tries > maxTries) return quit();
    const label = w.label('btn-wizard-next');
    const started = w.dev.counts.begin > 0 && w.dev.cal;
    if (!started && samples() === 0) {
      if (/^Calibrate anyway/.test(label) && !u.nearAnyway?.()) return leave();
      if (/^Try Guided anyway/.test(label) && (u.quickInstead?.() ?? false)) return leave();
      if (/^Try anyway/.test(label) && !u.farAnyway?.()) return leave();
      if (tries > 7) return leave();
      if (!await w.press('btn-wizard-next')) return quit();
      if (w.now() > 0 && !w.dev.cal) await w.wait(400);
      continue;
    }
    if (samples() >= 4) {
      // Ultimo passo fatto: il bottone chiude e avvia il test drift.
      cancelUnplug();
      await w.press('btn-wizard-next');
      await w.wait(300);
      break;
    }
    const inCorner = !w.h.$('wizard-diagram').classList.contains('hidden');
    const c = u.corner?.(samples()) ?? {};
    if (inCorner && needMove) {
      await w.corner(samples(), c);
      if (c.touch) w.hold(c.touch);
      await w.wait(c.delayMs ?? 400);
    }
    if (w.openModal() !== 'modal-wizard') break;
    const had = samples(), refBefore = inCorner;
    if (!await w.press('btn-wizard-next')) { if (w.openModal() !== 'modal-wizard') break; return quit(); }
    const progressed = samples() > had || (!refBefore && !w.h.$('wizard-diagram').classList.contains('hidden'));
    needMove = true;
    if (progressed || w.openModal() !== 'modal-wizard') continue;
    timeouts++;
    const act = u.afterTimeout?.(timeouts, w.can('btn-wizard-escape')) ?? 'redo';
    await w.wait(u.reactMs ?? 1500);
    if (act === 'quit') return quit();
    if (act === 'escape' && w.can('btn-wizard-escape')) { w.h.confirmAnswer = true; await w.press('btn-wizard-escape'); }
    needMove = act !== 'press';
  }
  cancelUnplug();
  await w.wait(300);
  return outcomeSince(w, n, 'guided');

  async function quit() {
    cancelUnplug();
    w.h.confirmAnswer = true;
    if (u.quitBy !== 'unplug' && w.can('btn-wizard-cancel')) await w.press('btn-wizard-cancel');
    if (w.openModal() === 'modal-wizard') w.unplug();
    await w.wait(500);
    return outcomeSince(w, n, 'guided');
  }
}

// ------------------------------------------------------------------ Range
// u: { quitAt, turnMs, reverse: bool, oneAtATime, reach, finishAnyway: bool, check: bool, maxMs }
export async function range(w, u = {}) {
  const n = countEvents(w);
  if (!await w.press('btn-range')) return { kind: 'range', outcome: 'unavailable' };
  await w.wait(300);
  if (w.openModal() !== 'modal-range') return { kind: 'range', outcome: 'unavailable' };
  return rangeBody(w, u, n);
}
async function rangeBody(w, u, n) {
  if (u.cancelIntro) { await w.press('btn-range-cancel'); await w.wait(300); return outcomeSince(w, n, 'range'); }
  if (!await w.press('btn-range-start')) return { kind: 'range', outcome: 'unavailable' };
  await w.wait(u.leadMs ?? 800);
  if (w.openModal() !== 'modal-range') return outcomeSince(w, n, 'range');
  const cancel = plannedUnplug(w, u.quitAt);
  const t0 = w.now(), turn = u.turnMs ?? 900;
  // Chi segue le istruzioni gira in un verso e poi nell'altro; gli altri
  // cambiano verso solo dopo un po', o mai.
  const flipAfter = u.reverse === false ? (u.lateFlipMs ?? Infinity) : turn * 2.6;
  const dir = () => (Math.floor((w.now() - t0) / flipAfter) % 2 ? -1 : 1);
  let hands = u.oneAtATime ? w.rotate({ sticks: [0], turnMs: turn, dir, reach: u.reach }) : w.rotate({ turnMs: turn, dir, reach: u.reach });
  let swapAt = u.oneAtATime ? t0 + turn * 5.4 : Infinity, side = 0;
  let offeredAt = null;
  const maxMs = u.maxMs ?? 90_000;
  while (w.openModal() === 'modal-range' && !w.dev.unplugged) {
    await w.wait(500);
    if (w.now() >= swapAt) {
      hands.forEach(x => x.release());
      side = 1 - side;
      hands = w.rotate({ sticks: [side], turnMs: turn, dir, reach: u.reach });
      swapAt = w.now() + turn * 5.4;
    }
    if (w.can('btn-range-done')) {
      const label = w.label('btn-range-done');
      if (/^Done/.test(label) || (/^Finish anyway/.test(label) && (u.finishAnyway ?? true) && w.now() - (offeredAt ??= w.now()) >= (u.patienceMs ?? 0))) {
        w.h.confirmAnswer = true;
        await w.wait(u.noticeMs ?? 0);
        break;
      }
    }
    if (w.now() - t0 > maxMs) { w.unplug(); break; }
  }
  if (w.openModal() === 'modal-range' && !w.dev.unplugged) {
    await w.press('btn-range-done');
    if (!u.check) hands.forEach(x => x.release());
    await w.wait(400);
  }
  cancel();
  // Passo di verifica: un altro giro, o salta; poi parte il test drift.
  for (let k = 0; k < 4 && w.openModal() === 'modal-range' && !w.dev.unplugged; k++) {
    if (u.check) await w.wait(turn * 1.3);
    hands.forEach(x => x.release());
    await w.wait(300);
    if (!await w.press('btn-range-done')) break;
    await w.wait(300);
  }
  hands.forEach(x => x.release());
  await w.wait(400);
  return outcomeSince(w, n, 'range');
}

// ------------------------------------------------------------------ Write
export async function flash(w, { confirmGuarded = true, unplugAt } = {}) {
  if (!await w.press('btn-flash')) return { kind: 'flash', outcome: 'unavailable' };
  await w.wait(250);
  if (w.openModal() !== 'modal-flash') return { kind: 'flash', outcome: 'unavailable' };
  if (!w.can('btn-flash-go')) {
    if (!confirmGuarded) { await w.press('btn-flash-cancel'); await w.wait(250); return { kind: 'flash', outcome: 'cancelled' }; }
    w.h.$('flash-ack').checked = true;
    w.h.$('flash-ack').dispatch('change');
  }
  const cancel = plannedUnplug(w, unplugAt);
  await w.press('btn-flash-go');
  cancel();
  await w.wait(400);
  if (w.openModal() === 'modal-flash') { await w.press('btn-flash-cancel'); await w.wait(250); }
  return { kind: 'flash', outcome: w.h ? w.lastEvent('flash')?.result ?? 'none' : 'none' };
}

// Test drift: la pagina lo avvia da sola dopo quasi tutto; qui si aspetta.
export async function retest(w) {
  if (!await w.press('btn-retest')) return { kind: 'drift', outcome: 'unavailable' };
  await w.wait(5500);
  return { kind: 'drift', outcome: 'done' };
}
export { uni, expo, logNormal, sign };
