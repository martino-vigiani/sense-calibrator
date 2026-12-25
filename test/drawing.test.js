// Il ciclo di disegno costa solo quando c'è qualcosa da vedere: niente senza
// controller, niente a stick fermo, di nuovo tutto appena lo stick si muove.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadApp, makeDevice } from './helpers/app-harness.mjs';
import { VClock } from '../ops/sim/vclock.mjs';

const countDraws = h => h.eval(`(() => {
  const c = { n: 0 };
  const draw = dialL.draw;
  dialL.draw = function () { c.n += 1; return draw.call(this); };
  return c;
})()`);

test('no controller: the page schedules no animation frame', async () => {
  const h = await loadApp();
  await h.advance(1000);
  assert.equal(h.raf.pending.size, 0);
});

test('dials redraw while the stick moves, not while it rests, and stop with the controller', async () => {
  const clock = new VClock();
  const dev = makeDevice(clock, { noise: 0, drift: [[3.5, -1.5], [0, 0]] });
  const h = await loadApp({ clock, authorized: [dev] });
  const draws = countDraws(h);
  await h.advance(3000);

  draws.n = 0;
  await h.advance(1000);
  assert.equal(draws.n, 0, 'still stick: nothing to redraw');

  dev.sticks[0].rest = [20, 0];
  await h.advance(200);
  assert.ok(draws.n >= 10, `moved stick: redrawn (${draws.n})`);
  assert.ok(Math.abs(h.eval('dialL.x') - h.peek().sticks.lx) < 1e-9, 'the dial shows the live position');

  await h.advance(2000);
  draws.n = 0;
  await h.click('btn-zoom-l');
  await h.advance(100);
  assert.equal(draws.n, 1, 'zoom on a still stick redraws once');

  dev.unplug();
  h.hid.fire('disconnect', dev);
  await h.advance(100);
  assert.equal(h.pendingRaf(h.ctx.frame), 0, 'unplugged: the loop stops');

  const again = makeDevice(clock, { noise: 0, drift: [[-6.5, 0], [0, 0]] });
  h.hid.authorized.push(again);
  h.hid.fire('connect', again);
  draws.n = 0;
  await h.advance(300);
  assert.equal(h.pendingRaf(h.ctx.frame), 1, 'one loop after a reconnect');
  assert.ok(draws.n > 0, 'drawn for the new controller');
  assert.ok(h.eval('dialL.trail').every(p => p.x <= 0), 'no trail from the previous controller');
});
