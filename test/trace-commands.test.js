// Il controllo più importante delle tracce (docs/raw-traces.md, controllo 1): il
// controller virtuale riceve gli stessi comandi, negli stessi istanti, con il
// registratore spento, acceso o rotto in ogni suo metodo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { onCommand } from '../ops/sim/scenarios/_hooks.mjs';
import { FAR, guided, hangReplies, OFF, quick, rotate, setup, touch, unplug } from './helpers/trace-app.mjs';

const METHODS = ['setOn', 'report', 'begin', 'mark', 'endRun', 'endLap', 'tailAlive', 'setHidden', 'disconnect', 'discard', 'release', 'noteSkipped'];
const GETTERS = ['current', 'skipped', 'heldBytes', 'on'];
function breakRecorder(h, names) {
  for (const name of names) {
    h.eval(`Object.defineProperty(recorder, ${JSON.stringify(name)}, ${GETTERS.includes(name)
      ? '{ configurable: true, get() { throw new Error("recorder broken"); } }'
      : '{ configurable: true, writable: true, value() { throw new Error("recorder broken"); } }'})`);
  }
}

// Ogni scenario guida la pagina sempre allo stesso modo; il confronto è sul
// registro completo dei comandi del controller (byte, ordine, istanti).
const SCENARIOS = {
  'Quick, success': { each: [...METHODS, ...GETTERS], run: async ({ h }) => { await quick(h); await h.advance(1000); } },
  'Quick, stall and Cancel': {
    prepare: (dev, clock) => onCommand(dev, 'sample', 2, () => touch(dev, { stick: 0, t0: clock.now() + 10, dur: 60_000, tail: 100, amp: [8, 0] })),
    run: async ({ h }) => {
      await h.click('btn-quick');
      const go = h.click('btn-quick-go');
      await h.advance(22_000);
      await h.click('btn-quick-cancel');
      await h.run(go);
      await h.advance(70_000);
      await quick(h); // bloccato: nessun comando
    },
  },
  'Quick, begin refused and repaired': {
    prepare: dev => { dev.module.beginWhileOpen = 'refuse'; dev.command(0x82, new Uint8Array([1, 1, 1])); },
    run: async ({ h, A }) => {
      await quick(h);
      const ops = A.commandLog.map(c => c.op).filter(op => ['begin', 'sample', 'end'].includes(op));
      assert.deepEqual(ops.slice(0, 4), ['begin', 'end', 'begin', 'sample'], 'the refused begin is repaired');
    },
  },
  'Quick, reply that never comes': {
    prepare: dev => hangReplies(dev, 'sample'),
    run: async ({ h }) => { await quick(h); await h.advance(3000); },
  },
  'Quick, unplugged mid pass, then a second controller': {
    each: ['setOn', 'begin', 'endRun', 'disconnect', 'release', 'current'],
    devices: 2,
    run: async ({ h, A, B }) => {
      await h.click('btn-quick');
      const orphan = h.click('btn-quick-go');
      await h.advance(3000);
      assert.ok(A.counts.sample > 0);
      unplug(h, A);
      h.hid.chooser.push(B);
      await h.run(h.click('btn-connect'));
      await h.advance(3000);
      await h.run(orphan);
      await quick(h);
    },
  },
  'Guided, success': { drift: FAR, run: async ({ h, A }) => { await guided(h, A); await h.advance(15_000); } },
  'Range, complete and checked': {
    each: ['endRun', 'endLap', 'tailAlive'],
    run: async ({ h, A }) => {
      await h.run(h.click('btn-range')); await h.run(h.click('btn-range-start'));
      await rotate(h, A);
      await h.run(h.click('btn-range-done'));
      await h.advance(3000);
      await rotate(h, A);
      await h.advance(62_000);
    },
  },
  'Quick, page hidden in the middle': {
    run: async ({ h }) => {
      await h.click('btn-quick');
      const go = h.click('btn-quick-go');
      await h.advance(2500);
      h.setHidden(true);
      await h.advance(1500);
      h.setHidden(false);
      await h.advance(50_000);
      await h.run(go);
    },
  },
};
async function play(scenario, mode) {
  const load = mode === 'off' ? OFF : {};
  const ctx = await setup({ drift: scenario.drift, prepare: scenario.prepare, devices: scenario.devices, ...load });
  if (Array.isArray(mode)) breakRecorder(ctx.h, mode);
  await scenario.run(ctx);
  const log = [ctx.A, ctx.B].filter(Boolean).map(dev => dev.commandLog);
  const { busy, unsaved } = ctx.h.peek();
  return { log, end: { busy, unsaved, panel: ctx.h.$('calib-outcome').innerHTML }, h: ctx.h };
}
for (const [name, scenario] of Object.entries(SCENARIOS)) {
  test(`identical commands with the recorder off, on and broken: ${name}`, async () => {
    const off = await play(scenario, 'off');
    assert.ok(off.log[0].length > 3, 'the scenario sends commands');
    assert.equal(off.h.traceUploads.length, 0);
    const on = await play(scenario, 'on');
    assert.ok(on.h.eval('recorder.current !== null || traceQueue.states().length > 0'), 'and with the recorder on it is recorded');
    assert.deepEqual(on.log, off.log);
    assert.deepEqual(on.end, off.end);
    // Tutto rotto si spegne al primo errore: un metodo alla volta prova anche
    // gli ingressi che verrebbero dopo.
    for (const broken of [[...METHODS, ...GETTERS], ...(scenario.each ?? []).map(m => [m])]) {
      const got = await play(scenario, broken);
      assert.deepEqual(got.log, off.log, `broken: ${broken}`);
      assert.deepEqual(got.end, off.end, `broken: ${broken}`);
    }
  });
}
test('identical commands when the observer that DS5 calls throws', async () => {
  const off = await play(SCENARIOS['Quick, success'], 'off');
  const ctx = await setup();
  ctx.h.eval('ds5').onCommand = () => { throw new Error('observer broken'); };
  await SCENARIOS['Quick, success'].run(ctx);
  assert.deepEqual([ctx.A.commandLog], off.log);
});
