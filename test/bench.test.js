import test from 'node:test';
import assert from 'node:assert/strict';
import { DS5 } from '../js/ds5.js';
import { BenchClock } from '../ops/sim/bench/clock.mjs';
import { drawController, makeBenchDevice, PCT } from '../ops/sim/bench/device.mjs';
import { fuzzProfile, planFor, runPlan, shrink } from '../ops/sim/bench/fuzz.mjs';
import { Invariants } from '../ops/sim/bench/invariants.mjs';
import { compare, estimate, METRICS } from '../ops/sim/bench/metrics.mjs';
import { BENCH_PARAMS as P } from '../ops/sim/bench/params.mjs';
import { patchParams } from '../ops/sim/bench/pool.mjs';
import { rng } from '../ops/sim/bench/rand.mjs';
import { runVisit } from '../ops/sim/bench/visit.mjs';
import { World } from '../ops/sim/bench/world.mjs';
import * as act from '../ops/sim/bench/actions.mjs';

// Sottoinsieme veloce del banco (ops/sim/bench): semi fissi, solo popolazione
// sintetica, il vero js/app.js. Il giro lungo è `npm run bench`.

const calm = (over = {}) => ({
  board: 'BDM-030', fw: 0x0110002a, refuses: false, serial: 'E8000000001', lateMs: 0.3, batch: 1,
  sticks: [0, 1].map(i => ({ rest: i ? [2, -3] : [9, 4], noise: 0.05, landLsb: 0.4, creepLsb: 0, creepMs: 1000, capture: [0, 0], contact: null })),
  ...over,
});
const show = r => r.violations.map(v => `${v.rule} (step ${v.step}): ${v.detail}`).join('\n');

test('arbitrary sequences break no safety rule', async t => {
  for (let seed = 1; seed <= 8; seed++) {
    await t.test(`fuzz seed ${seed}`, async () => {
      const r = await runPlan(planFor(seed));
      assert.equal(show(r), '', `npm run bench -- --replay ${seed}`);
    });
  }
});

test('plausible visits break no safety rule and emit valid events', async () => {
  let events = 0;
  for (let seed = 1; seed <= 4; seed++) {
    const r = await runVisit(seed);
    assert.equal(show(r), '', `npm run bench -- --visit ${seed}`);
    events += r.pages.flat().length;
  }
  assert.ok(events > 8, `only ${events} events in 4 visits: the visits did nothing`);
});

test('a seed is a visit: same events and same controller every time', async () => {
  const a = await runVisit(3), b = await runVisit(3);
  assert.deepEqual(a, b);
  assert.notDeepEqual((await runVisit(4)).steps.concat(a.simMs), a.steps.concat(0));
});

test('the invariants notice a sabotaged app', async t => {
  const visit = async (fn, prepare) => {
    const inv = new Invariants();
    const w = new World({ seed: 5, profile: calm(), checks: inv });
    prepare?.(w);
    await w.load();
    await w.wait(4500);
    inv.begin(w);
    await fn(w);
    inv.end(w);
    w.dev.kill();
    return new Set(inv.violations.map(v => v.rule));
  };
  await t.test('control: an untouched Quick is clean', async () => {
    const rules = await visit(async w => { assert.equal((await act.quick(w)).outcome, 'centered'); });
    assert.deepEqual([...rules], []);
  });
  await t.test('a commit without its samples', async () => {
    const real = DS5.prototype.calibSample;
    DS5.prototype.calibSample = async () => {};
    try { assert.ok((await visit(w => act.quick(w))).has('partial-commit')); } finally { DS5.prototype.calibSample = real; }
  });
  await t.test('a lost unsaved mark', async () => {
    const rules = await visit(w => act.quick(w), w => {
      const set = w.session.set.bind(w.session);
      w.session.set = (k, v) => (k === 'sense-unsaved-in-tab' ? w.session : set(k, v));
    });
    assert.ok(rules.has('unsaved-not-tracked'));
  });
  await t.test('a command nobody asked for', async () => {
    const rules = await visit(w => w.h.run(w.dev.sendFeatureReport(0x82, new Uint8Array([1, 1, 1]))));
    assert.ok(rules.has('command-without-click'));
  });
  await t.test('a write while a session is open, and a leaked serial', async () => {
    const rules = await visit(async w => {
      w.dev.cal = [[[], []], [[], []]];
      await w.h.run(w.dev.sendFeatureReport(0x80, new Uint8Array([3, 2, 101])));
      w.h.store.set('x', w.dev.profile.serial);
    });
    assert.ok(rules.has('write-with-open-session') && rules.has('serial-leak'));
  });
});

test('a failing plan shrinks to the steps that matter', async () => {
  const real = DS5.prototype.calibSample;
  DS5.prototype.calibSample = async () => {};
  try {
    const plan = { seed: 2, wild: false, steps: [{ op: 'wait', ms: 500 }, { op: 'quick', giveUpStall: true }, { op: 'flick' }] };
    const small = await shrink(plan, 'partial-commit', { budget: 10 });
    assert.deepEqual(small.steps, [{ op: 'quick' }]);
  } finally { DS5.prototype.calibSample = real; }
});

test('controllers: capture error leans by board, and draws repeat', () => {
  const lean = board => {
    let plus = 0, minus = 0;
    for (let s = 0; s < 1500; s++) {
      const table = drawController(rng(s), patchParams(P, { boards: { [board]: 1 } })).sticks[0].capture[0];
      if (table >= 2) plus++; if (table <= -2) minus++;
    }
    return { plus, minus };
  };
  const mid = lean('BDM-030'), late = lean('BDM-040');
  assert.ok(mid.plus > 3 * Math.max(1, mid.minus), JSON.stringify(mid));
  assert.ok(late.minus > 3 * Math.max(1, late.plus), JSON.stringify(late));
  assert.deepEqual(drawController(rng(9), P), drawController(rng(9), P));
  assert.deepEqual(fuzzProfile(12, true), fuzzProfile(12, true));
});

test('device: releases move the rest point, the stick stops at the rim, batches share a time', async () => {
  const clock = new BenchClock();
  const profile = calm({ batch: 4 });
  profile.sticks[0].landLsb = 3;
  const dev = makeBenchDevice(clock, profile, { seed: 3, P });
  await dev.open();
  const seen = [];
  dev.oninputreport = e => seen.push([clock.now(), e.data.getUint8(0)]);
  const wait = ms => clock.run(new Promise(r => clock.setTimeout(r, ms)));
  const before = [...dev.sticks[0].rest];
  dev.push({ stick: 0, dur: 300, to: [400, 0] });
  await wait(200);
  assert.ok(Math.abs(dev.pos(0, 0, clock.now())) <= 145);
  assert.ok(seen.at(-1)[1] >= 254);
  await wait(800);
  assert.notDeepEqual(dev.sticks[0].rest, before);
  assert.ok(Math.hypot(...dev.sticks[0].rest.map((v, i) => v - dev.sticks[0].home[i])) < P.landing.maxLsb + 1);
  const times = seen.map(x => x[0]);
  assert.ok(new Set(times).size <= times.length / 3, 'reports of a batch must carry the same time');
  dev.kill();
});

test('device: a firmware that refuses, and an open session that only a power-off closes', async () => {
  const clock = new BenchClock();
  const refuse = makeBenchDevice(clock, calm({ refuses: true }), { seed: 1, P });
  await refuse.open();
  await assert.rejects(clock.run(new DS5(refuse, null, { timers: clock }).calibBegin({ repair: false })));
  assert.equal(refuse.cal, null);
  refuse.kill();
  const dev = makeBenchDevice(clock, calm(), { seed: 1, P });
  await dev.open();
  const ds5 = new DS5(dev, null, { timers: clock });
  await clock.run(ds5.calibBegin({ repair: false }));
  await assert.rejects(clock.run(ds5.calibBegin({ repair: false })));
  assert.ok(dev.cal, 'the first session must still be open');
  dev.powerCycle();
  await clock.run(ds5.calibBegin({ repair: false }));
  assert.equal(dev.calibEnds, 0);
  dev.kill();
});

test('fidelity verdicts: ok, wrong and unclear', () => {
  const m = { ...METRICS.find(x => x.name === 'centered (of all runs)'), values: v => v };
  const flat = (n, share) => Array.from({ length: n }, (_, i) => [i < n * share ? 1 : 0]);
  const e = (n, s) => estimate(flat(n, s), m, { reps: 400 });
  assert.equal(compare(e(4000, 0.5), e(4000, 0.5), m).verdict, 'ok');
  assert.equal(compare(e(1000, 0.5), e(1000, 0.7), m).verdict, 'wrong');
  assert.equal(compare(e(40, 0.5), e(40, 0.55), m).verdict, 'unclear');
  assert.equal(compare(e(10, 0.5), e(1000, 0.9), m).verdict, 'unclear', 'too few visits is never a verdict');
  assert.throws(() => patchParams(P, { 'user.nope': 1 }), /unknown bench parameter/);
  assert.ok(PCT > 1.27 && PCT < 1.28);
});
