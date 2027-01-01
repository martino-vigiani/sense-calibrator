// Ciò che i test delle tracce nella pagina hanno in comune: la pagina con i suoi
// controller virtuali, le mani, e le tracce spedite già decodificate.
import assert from 'node:assert/strict';
import { validateTraceHeader } from '../../js/trace/format.js';
import { decodePart } from '../../ops/calib-telemetry/trace-part.mjs';
import { VClock } from '../../ops/sim/vclock.mjs';
import { loadApp, makeDevice } from './app-harness.mjs';
import { withSerial } from './serial.mjs';

export const DRIFTING = [[3.2, -0.3], [-0.1, 0.4]];
export const FAR = [[24, -9], [-2, 3]];
export const CORNERS = [[-85, -85], [85, -85], [-85, 85], [85, 85]];
export const OFF = { storage: { 'sense-telemetry-consent': '0', 'sense-telemetry-notice': '1', 'sense-telemetry-scope': '6' } };

export async function setup({ drift = DRIFTING, prepare, devices = 1, seed = 11, ...load } = {}) {
  const clock = new VClock();
  const devs = Array.from({ length: devices }, (_, i) => makeDevice(clock, { seed: seed + i, drift, name: `DualSense ${'AB'[i]}` }));
  devs.forEach((dev, i) => withSerial(dev, `E8475SERIAL4242${'XY'[i]}`));
  prepare?.(devs[0], clock);
  const h = await loadApp({ clock, authorized: [devs[0]], ...load });
  await h.advance(5000);
  return { h, clock, A: devs[0], B: devs[1] };
}
export function touch(dev, entry) {
  if (entry.tail === undefined) entry.tail = 40;
  dev.touches.push(entry);
  return entry;
}
export function change(h, id, checked) {
  const box = h.$(id);
  box.checked = checked;
  box.dispatch('change');
}
export async function quick(h) {
  await h.click('btn-quick');
  await h.run(h.click('btn-quick-go'));
}
export async function corner(h, dev, amp) {
  const t0 = h.clock.now() + 20;
  for (const stick of [0, 1]) touch(dev, { stick, t0, dur: 400, amp });
  await h.advance(650);
}
export async function guided(h, dev) {
  await h.click('btn-wizard');
  await h.startGuided();
  for (const amp of CORNERS) {
    await corner(h, dev, amp);
    await h.run(h.click('btn-wizard-next'));
  }
}
export async function rotate(h, dev) {
  let from = h.clock.now() + 10;
  for (const [turns, dir] of [[2.2, 1], [1.2, -1]]) {
    const start = from;
    const dur = turns * 800;
    for (const stick of [0, 1]) {
      touch(dev, { stick, t0: start, dur, tail: 1, at: (t, ax) => {
        const a = dir * 2 * Math.PI * (t - start) / 800;
        return 127.5 * (ax === 0 ? Math.cos(a) : Math.sin(a));
      } });
    }
    from = start + dur;
  }
  await h.advance(from - h.clock.now() + 100);
}
export function hangReplies(dev, op) {
  const receive = dev.receiveFeatureReport.bind(dev);
  dev.receiveFeatureReport = id => (id === 0x83 && dev.commandLog.at(-1)?.op === op ? new Promise(() => {}) : receive(id));
}
export const unplug = (h, dev) => { dev.unplug(); h.hid.fire('disconnect', dev); };
export const decoded = h => h.traceUploads.map(u => decodePart(Buffer.from(u.body)));
// Le tracce della visita, con le parti di ognuna unite.
export function tracesOf(h) {
  const all = new Map();
  for (const part of decoded(h)) {
    assert.equal(validateTraceHeader(part.header), null);
    const t = all.get(part.header.trace) ?? all.set(part.header.trace, { header: part.header, markers: [] }).get(part.header.trace);
    t.markers.push(...part.markers);
  }
  return [...all.values()];
}
