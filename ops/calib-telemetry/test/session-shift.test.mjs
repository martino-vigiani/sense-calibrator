import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionShifts, summarizeShifts } from '../session-shift.mjs';

// Report sintetico: una riga al secondo, avvio a 10 s, sessione da 12 a 17 s.
// `shift` si applica all'X sinistro solo mentre la sessione è aperta.
function report({ op = 'quick', shift = 0, residual = 0.5, commitEvent = true, committed = true, noisyFrom = null } = {}) {
  const trace = [];
  for (let s = 0; s < 25; s++) {
    const inside = s >= 12 && s < 17;
    const x = s < 12 ? 4.5 : inside ? 4.5 + shift : residual;
    const spread = noisyFrom !== null && s >= noisyFrom && s < 17 ? 60 : 1;
    trace.push({ t: s * 1000, n: 250, l: [x, 0.5, spread], r: [0.5, 0.5, 0] });
  }
  const axes = [[residual * 2, 1], [1, 1]];
  const event = op === 'quick' ? { type: op, committed, passAxes: committed ? [axes] : [] } : { type: op, committed, afterAxes: axes };
  return {
    trace,
    events: [
      { t: 0, type: 'connect', board: 'BDM-030' },
      { t: 10_000, type: 'start', op },
      ...(commitEvent ? [{ t: 17_000, type: 'unsaved', on: true }] : []),
      { t: 19_000, type: 'calib', event },
    ],
  };
}

test('an axis that shifts only while the session is open is reported with its opposite residual', () => {
  for (const commitEvent of [true, false]) {
    const [lx, ...others] = sessionShifts(report({ shift: -3, residual: 3.5, commitEvent }));
    assert.deepEqual(lx, { op: 'quick', board: 'BDM-030', axis: 'left x', shift: -3, residual: 3.5 });
    assert.deepEqual(others.map(r => r.shift), [0, 0, 0], 'the other axes did not move');
  }
});

test('Guided counts too; an unapplied run and a stick that never held still are left out', () => {
  assert.equal(sessionShifts(report({ op: 'guided', shift: 40, residual: -40, commitEvent: false }))[0].shift, 40);
  assert.deepEqual(sessionShifts(report({ committed: false })), []);
  assert.deepEqual(sessionShifts(report({ noisyFrom: 11 })), []);
});

test('the summary separates shifted axes from steady ones', () => {
  const s = summarizeShifts([report({ shift: -3, residual: 3.5 }), report(), report({ residual: 2.5 })]);
  assert.deepEqual([s.reports, s.runs, s.reportsWithShift], [3, 3, 1]);
  assert.deepEqual([s.shifted.axes, s.shifted.offCenter, s.shifted.oppositeSign, s.shifted.medianErrorLsb], [1, 1, 1, 0.5]);
  assert.deepEqual(s.steady, { axes: 11, offCenter: 1 }, 'a residual without a shift stays visible: it would count against the hypothesis');
  assert.equal(summarizeShifts([]).shifted.medianErrorLsb, null);
});
