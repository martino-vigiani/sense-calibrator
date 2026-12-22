// I blocchi che seguono un controller (js/calib/controller-locks.js), da soli:
// nessuna pagina, nessun HID. Il comportamento nella pagina vera è in
// power-cycle-lock.test.js e guided-and-range.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCenterLocks, createPowerCycleLocks, createRangeLocks } from '../js/calib/controller-locks.js';

const memoryFlag = (value = null) => ({
  value,
  get() { return this.value; },
  set(v = '1') { this.value = v; },
  clear() { this.value = null; },
});
const A = 'key-a';
const B = 'key-b';

test('a lock is suspended on a different controller and comes back: A → B → A', () => {
  const range = createRangeLocks({ flag: memoryFlag() });
  range.set('incomplete', A);
  assert.equal(range.reasonFor(A), 'incomplete');
  assert.equal(range.reasonFor(B), null);
  range.set('closed', B);
  range.set(null, B);
  assert.equal(range.reasonFor(B), null);
  assert.equal(range.reasonFor(A), 'incomplete', 'clearing B never touches A');
});

test('an unreadable serial counts as the same controller, and never clears a keyed lock', () => {
  const range = createRangeLocks({ flag: memoryFlag() });
  range.set('error', A);
  assert.equal(range.reasonFor(null), 'error');
  range.set(null, null);
  assert.equal(range.reasonFor(A), 'error');
  assert.equal(range.reasonFor(null), 'error');
});

test('a keyless lock exempts only the controllers that cleared it', () => {
  const flag = memoryFlag('1');
  const range = createRangeLocks({ flag });
  assert.equal(range.reasonFor(A), 'reload');
  range.set(null, A);
  assert.equal(range.reasonFor(A), null);
  assert.equal(range.reasonFor(B), 'reload');
  assert.equal(flag.value, '1', 'the tab flag stays while any lock is left');
});

test('range: a begin that never left puts the previous lock back', () => {
  const flag = memoryFlag();
  const range = createRangeLocks({ flag });
  range.set('incomplete', A);
  const previous = range.locks.get(A);
  range.set('error', A);
  range.restore(A, previous);
  assert.equal(range.reasonFor(A), 'incomplete');
  range.restore(A, undefined);
  assert.equal(range.reasonFor(A), null);
  assert.equal(flag.value, null);
});

test('power cycle: the lock also follows the same DS5 object, whatever its key', () => {
  const power = createPowerCycleLocks({ flag: memoryFlag() });
  const device = {};
  power.mark(device, A);
  assert.ok(power.lockFor(device, B));
  assert.equal(power.lockFor({}, B), null);
  assert.equal(power.clear({}, B), false, 'nothing applies: nothing to clear');
  assert.equal(power.clear(device, B, 'restart'), true);
  assert.equal(power.locks.size, 0);
  assert.equal(power.clearedBy(B), 'restart');
});

test('power cycle: any unknown tab flag blocks after a reload, and calibBegin never repairs', () => {
  for (const value of ['1', 'something-newer']) {
    const flag = memoryFlag(value);
    const power = createPowerCycleLocks({ flag });
    assert.equal(power.repairAllowed, false);
    assert.equal(power.lockFor({}, A).reload, true);
    power.clear({}, A);
    assert.equal(power.lockFor({}, A), null);
    assert.ok(power.lockFor({}, B), 'one restart does not free the others');
    assert.ok(flag.value);
    assert.equal(power.repairAllowed, false, 'a cleared lock does not bring repairs back');
  }
});

test('session guard: flag up before the command, down after a clean end, kept after a mark', () => {
  const flag = memoryFlag();
  const power = createPowerCycleLocks({ flag });
  const guard = power.openGuard();
  assert.equal(flag.value, '1');
  assert.equal(power.repairAllowed, false);
  power.releaseGuard(guard);
  assert.equal(flag.value, null);
  assert.equal(power.repairAllowed, true);

  const second = power.openGuard();
  power.mark({}, A);
  power.releaseGuard(second);
  assert.equal(flag.value, '1', 'the flag now belongs to the lock');
  assert.equal(power.repairAllowed, false);
});

test('session guard: an orphan guard cannot release the current one', () => {
  const flag = memoryFlag();
  const power = createPowerCycleLocks({ flag });
  const orphan = power.openGuard();
  const current = power.openGuard();
  power.releaseGuard(orphan);
  assert.equal(flag.value, '1');
  assert.equal(power.repairAllowed, false);
  power.releaseGuard(current);
  assert.equal(flag.value, '1', 'the orphan had already raised it: stay blocked on reload');
});

test('center: the tab flag says guarded only when no lock is disabled', () => {
  const flag = memoryFlag();
  const center = createCenterLocks({ flag, modeOf: c => c.mode });
  const view = (mode, worst = 5) => ({ outcome: 'centered', center: { mode, committed: true, worst } });
  center.remember(view('guarded'), A);
  assert.equal(flag.value, 'guarded');
  center.remember(view('disabled'), B);
  assert.equal(flag.value, '1');
  center.remember(view('allowed'), B);
  assert.equal(flag.value, 'guarded');
  assert.equal(center.lockFor(A).view.outcome, 'centered');
  center.saved(A);
  assert.equal(flag.value, null);
});

test('center: after a reload only a measured commit or a save replaces the unknown result', () => {
  const flag = memoryFlag('guarded');
  const center = createCenterLocks({ flag, modeOf: c => c.mode });
  assert.deepEqual([center.lockFor(A).reload, center.lockFor(A).mode], [true, 'guarded']);
  center.remember({ outcome: 'unverified', center: { mode: 'guarded', committed: true, worst: null } }, A);
  assert.equal(center.lockFor(B).reload, true);
  center.remember({ outcome: 'centered', center: { mode: 'allowed', committed: true, worst: 0.6 } }, A);
  assert.equal(center.lockFor(B), null);
  assert.equal(flag.value, null);
  assert.equal(createCenterLocks({ flag: memoryFlag('1'), modeOf: c => c.mode }).lockFor(null).mode, 'disabled');
});
