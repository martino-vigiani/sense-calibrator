// js/calib/rest-point.js: consiglio sul punto di riposo, spento di default.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

import { createLandingDetector } from '../js/calib/landing.js';
import { REST_POINT_DEFAULTS, createRestPointAdvisor, landingCenter } from '../js/calib/rest-point.js';

const land = (x, y = 0, stick = 'left') => ({ stick, landAxes: [x, y] });
const on = more => createRestPointAdvisor({ enabled: true, ...more });
const run = (a, list) => list.map(([x, y]) => { a.push(land(x, y)); return a.status('left').advice; });

test('ships off: no memory, no advice', () => {
  assert.equal(REST_POINT_DEFAULTS.enabled, false);
  const a = createRestPointAdvisor();
  assert.equal(a.push(land(1)), false);
  assert.deepEqual(a.status('left'), { advice: 'off', count: 0, center: null, distLsb: null });
});

test('is not wired into the page and sends nothing', () => {
  const root = new URL('../', import.meta.url);
  const files = readdirSync(new URL('js/', root), { recursive: true }).filter(f => f.endsWith('.js') && !f.endsWith('rest-point.js'));
  for (const f of [...files.map(x => `js/${x}`), 'index.html']) {
    assert.doesNotMatch(readFileSync(new URL(f, root), 'utf8'), /rest-point\.js/, f);
  }
  assert.doesNotMatch(readFileSync(new URL('js/calib/rest-point.js', root), 'utf8'), /^import|\.(calibBegin|calibSample|calibEnd|sendFeatureReport)\(/m);
});

test('per-axis median, even and odd', () => {
  assert.equal(landingCenter([]), null);
  assert.deepEqual(landingCenter([[1, 5], [9, 1], [2, 2]]), [2, 2]);
  assert.deepEqual(landingCenter([[0, 0], [2, 4]]), [1, 2]);
});

test('never ready before three landings, then ready only on a typical rest point', () => {
  assert.deepEqual(run(on(), [[2, 0], [2, 0], [2, 0]]), ['collect', 'collect', 'ready']);
  assert.deepEqual(run(on(), [[2, 0], [2, 0], [8, 0], [2, 1]]), ['collect', 'collect', 'collect', 'ready']);
});

test('abstains at the cap, keeps a bounded window and can still recover', () => {
  const far = i => [10 * (i % 2 ? 1 : -1) * (i + 1), 0];
  const a = on();
  const seen = run(a, Array.from({ length: 8 }, (_, i) => far(i)));
  assert.equal(seen.at(-1), 'abstain');
  assert.ok(seen.slice(0, 7).every(x => x === 'collect'));
  for (let i = 0; i < 8; i++) a.push(land(3));
  assert.deepEqual(a.status('left'), { advice: 'ready', count: 16, center: [3, 0], distLsb: 0 });
});

test('sticks are independent; bad input is ignored; reset forgets', () => {
  const a = on();
  for (let i = 0; i < 3; i++) a.push(land(1));
  assert.equal(a.status('right').advice, 'collect');
  for (const bad of [null, {}, land(NaN), { stick: 'left', landAxes: [1] }, land(1, 1, 'middle'), land(1, 1, 'toString')]) assert.equal(a.push(bad), false);
  assert.equal(a.status('left').count, 3);
  a.reset();
  assert.equal(a.status('left').count, 0);
});

test('works on the landings of the real detector', () => {
  const det = createLandingDetector();
  const a = on();
  const rests = [0, 6, 2, 2]; // LSB
  let t = 0, prev = 0;
  const advice = [];
  for (const r of rests) {
    for (let i = 0; i < 400; i++, t += 4) {
      const x = i < 150 ? prev : i < 200 ? 0.9 : r / 127.5;
      for (const l of det.push({ lx: x, ly: 0, rx: 0, ry: 0 }, t)) { a.push(l); advice.push(a.status('left').advice); }
    }
    prev = r / 127.5;
  }
  assert.deepEqual(advice, ['collect', 'collect', 'ready', 'ready']);
  assert.ok(Math.abs(a.status('left').center[0] - 2) < 0.11);
});
