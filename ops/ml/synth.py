"""Eventi v2 sintetici (nuvole di rilasci e corse Quick/Guided inventate) per
provare gli script senza telemetria. I numeri che ne escono non valgono nulla.
Uso: synth.py FILE [visite]"""
import json, sys
import numpy as np

r = np.random.default_rng(1)
B = ['BDM-010', 'BDM-020', 'BDM-030', 'BDM-040', 'BDM-050']
off = lambda ax: [round(float(np.hypot(*a)) / 2 * 100 / 127.5, 2) for a in ax]


def visit(i):
    day = ('2026-11-%02d' % (i % 28 + 1)) if i % 4 else ('2026-12-%02d' % (i % 18 + 1))
    base = dict(v=2, sid=f'{i:08x}', board=B[i % 5], receivedDay=day)
    good = [[1, 1], [1, -1]]; out = []; seq = 0
    for _ in range(int(r.integers(1, 4))):
        t = 'quick' if r.random() < .75 else 'guided'
        bef = [[int(2 * r.integers(-12, 13) + 1), 1], [int(2 * r.integers(1, 5) + 1), 1]]
        n = int(r.integers(1, 5)); ok = r.random() < (.85 if t == 'quick' else .3)
        P = [[[int(2 * r.integers(1, 5) + 1), 1], [1, 1]] for _ in range(n - 1)] + [good if ok else [[7, 1], [1, 1]]]
        e = dict(base, type=t, seq=seq, outcome='centered' if ok else 'residual', committed=True, needsPowerCycle=False,
                 before=off(bef), beforeAxes=bef, after=off(P[-1]), afterAxes=P[-1])
        if t == 'quick': e.update(start='normal', passes=[max(off(a)) for a in P], passAxes=P)
        out.append(e); seq += 1
    if out[-1]['type'] == 'quick':
        st = []
        for _ in (0, 1):
            m = int(r.integers(6, 20)); c = r.normal(0, 3, 2); s = r.gamma(2, 1.2)
            st.append(dict(count=m, recent=[dict(axes=[int(x) for x in np.round(c + s * r.normal(0, 1, 2))], sinceCalS=60) for _ in range(m)]))
        out.append(dict(base, type='landing', seq=seq, ref=seq - 1, opsSince=['quick'], sticks=st))
    return out


if __name__ == '__main__':
    n = int(sys.argv[2]) if len(sys.argv) > 2 else 400
    with open(sys.argv[1], 'w') as f:
        for i in range(n):
            for e in visit(i): f.write(json.dumps(e) + '\n')
