"""Prove senza telemetria: python -m unittest discover -s ops/ml/tests"""
import pathlib, shutil, subprocess, sys, tempfile, unittest
import numpy as np
ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / 'traces')]
import nets, tasks
from synthetic import many
from trace_format import HID_REPLY, HID_SEND, decode, encode_npz, from_reports, load_export
from trace_models import C, N, Rule, tensor

D = dict(sid='00000001', board='BDM-030', fw=17825834)


def quick(seq, before, after, passes=None, **k):
    ax = [[[1, 1], [1, 1]]] * len(passes or [1]); base = None if before is None else [before, .55]
    return dict(D, type='quick', seq=seq, start='normal', outcome='centered', committed=True, needsPowerCycle=False, before=base, beforeAxes=[[5, 1], [1, 1]],
                after=None if after is None else [after, .55], afterAxes=[[1, 1], [1, 1]], passes=passes or [after], passAxes=ax, durS=20, **k)


class Tasks(unittest.TestCase):
    def test_outcome_fields_never_reach_the_features(self):
        """Cambiare tutto ciò che si sa solo dopo non cambia le x della stessa riga."""
        a = quick(1, 4., .55); b = dict(quick(1, 4., 20.), outcome='catastrophic', needsPowerCycle=True, durS=900, afterAxes=[[-90, 1], [1, 1]], app=1)
        g = dict(D, type='guided', seq=2, before=[20., 1.], beforeAxes=[[50, 1], [1, 1]], after=None, afterAxes=None, durS=3, step=0, timeouts=0, escaped=False, outcome='error', committed=False, needsPowerCycle=True)
        for x, y, names in ((a, b, ('quick_ok', 'quick_bad', 'blocked')), (g, dict(g, step=5, timeouts=9, escaped=True, outcome='done', committed=True, durS=99, after=[1., 1.]), ('guided_done',))):
            first = quick(0, 3., .55); p, q = tasks.build({'s': [first, x]}), tasks.build({'s': [first, y]})
            for n in names: self.assertEqual((p[n][-1]['x'], p[n][-1]['key']), (q[n][-1]["x"], q[n][-1]["key"]))
        self.assertEqual(tasks.build({'s': [a]})['quick_ok'][0]['y'], 1.); self.assertEqual(tasks.build({'s': [b]})['quick_bad'][0]['y'], 1.)

    def test_next_pass_sees_only_earlier_checks(self):
        at = lambda p, n: dict(**{'pass': p}, attempt=1, noise=[n, n], stableFraction=1.)
        rows = lambda n: tasks.build({'s': [quick(0, 9., .55, [6., 3., .55], verification=dict(baselineNoise=[.1, .1], baselineRawNoise=.2, attempts=[at(1, .1), at(2, .1), at(3, n)]))]})['next_pass']
        a, b = rows(.1), rows(50.); self.assertEqual([r['y'] for r in a], [0., 1.]); self.assertEqual([r['x'] for r in a], [r['x'] for r in b])

    def test_save_and_leaving_events_are_ignored(self):
        v = [quick(0, 3., .55), dict(D, type='save', seq=1, result='disconnected'), quick(2, 4., .55)]
        self.assertEqual(tasks.build({'s': v})['quick_ok'][-1]['x'], tasks.build({'s': [v[0], v[2]]})['quick_ok'][-1]['x'])


class Nets(unittest.TestCase):
    def test_sizes_and_learning(self):
        for s, n in nets.LAYERS.items():
            m = nets.mlp(50, s, 0); k = sum(p.numel() for p in m.parameters()); self.assertEqual(k, nets.count(50, nets.width(50, s), n)); self.assertLess(abs(k / s - 1), .05)
        r = np.random.default_rng(0); X = r.normal(size=(400, 5)); y = (X[:, 0] > 0).astype(float); p = nets.Net(1000, (0., .01)).fit(X, y, np.arange(400) // 2).predict(X); self.assertGreater(((p > .5) == y).mean(), .9)


class Traces(unittest.TestCase):
    def test_adapter(self):
        R = np.zeros((10, 63), np.uint8); R[:, 15] = 0xFE; R[:, 16] = 0xFF
        m = [(0, 0xEE, 9), (3, HID_SEND, 1), (4, HID_REPLY, 1), (8, HID_SEND, 3), (9, HID_REPLY, 3)]
        t = from_reports(np.arange(10) / 250, R, m, 'g'); self.assertEqual(t.phases, [('before', 0, 3), ('session', 4, 8), ('after', 9, 10)]); self.assertEqual(int(t.ch['gx'][0]), -2)
        self.assertEqual(from_reports(np.arange(10) / 250, R, m[:3], 'g').phases[-1], ('session', 4, 10))
        for bad in (m[:1], m[:2]): self.assertRaises(ValueError, from_reports, np.arange(10) / 250, R, bad, 'g')
        self.assertRaises(ValueError, decode, b'boh!')

    def test_models_never_see_after(self):
        t = many(1, 3)[0]; x = tensor(t); s = Rule.score(t); _, a, _ = t.phases[2]
        for c in t.ch: t.ch[c] = t.ch[c].copy(); t.ch[c][a:] = 7
        self.assertEqual(x.shape, (C, N)); np.testing.assert_array_equal(x, tensor(t)); self.assertEqual(s, Rule.score(t))

    def test_round_trip_and_known_shift(self):
        T = many(40, 5); u = decode(encode_npz(T[0])); np.testing.assert_array_equal(u.ch['lx'], T[0].ch['lx']); self.assertEqual(u.phases, T[0].phases)
        C0 = [t for t in T if not t.labels['contact']]; s = Rule().fit(T).predict(C0)[1]; self.assertLess(np.abs(s - np.array([t.labels['shift'] for t in C0])).mean(), .6)


EXPORT_JS = """
import fs from 'node:fs';
const { synthTrace, dayRecord } = await import(process.argv[1] + '/trace-synth.mjs');
const { exportTraces, indexTraces, listDays } = await import(process.argv[1] + '/traces-reader.mjs');
const [src, out] = process.argv.slice(2);
const m = (i, code, a = 0) => ({ i, t: i * 4000, code, a });
const pass = o => [m(o, 0x10, 1), m(o, 0x12, 1), m(o + 50, 0x10, 3), m(o + 50, 0x12, 3)];
const quick = synthTrace({ total: 300, markers: [m(20, 1, 1), ...pass(100), ...pass(200), m(300, 2)] }).parts;
const blocked = synthTrace({ trace: 1, ordinal0: 1000 }).parts;
const cut = synthTrace({ trace: 2, ordinal0: 2000, total: 12500 }).parts.slice(0, 1);
const range = synthTrace({ trace: 3, ordinal0: 20000, kind: 'range' }).parts;
fs.mkdirSync(src);
fs.writeFileSync(src + '/2027-01-10.sctp', Buffer.concat([...quick, ...blocked, ...cut, ...range].map(dayRecord)));
exportTraces(indexTraces(listDays(src)).traces, out);
"""


@unittest.skipUnless(shutil.which('node'), 'serve node')
class Export(unittest.TestCase):
    def test_reader_export_feeds_the_models(self):
        """Dal file giornaliero del server al modello, con il decoder vero."""
        with tempfile.TemporaryDirectory() as d:
            subprocess.run(['node', '--input-type=module', '-e', EXPORT_JS, str(ROOT.parent / 'calib-telemetry'), d + '/src', d + '/out'], check=True)
            skipped = {}; T = load_export(d + '/out', skipped)
            self.assertEqual(skipped, {'no session': 1, 'missing parts': 1, 'not quick': 1})
            self.assertEqual([t.phases[:2] for t in T], [[('before', 0, 100), ('session', 100, 150)], [('before', 150, 200), ('session', 200, 250)]])
            raw = np.load(d + '/out/000000.npy')['report']
            self.assertTrue(np.array_equal(T[0].ch['ry'], raw[:, 3]))
            self.assertTrue(np.array_equal(T[0].ch['gx'], raw[:, 15].astype(np.int16) | raw[:, 16].astype(np.int8).astype(np.int16) << 8))
            self.assertEqual(Rule().fit(many(20)).predict(T)[1].shape, (2, 4))


if __name__ == '__main__':
    unittest.main()
