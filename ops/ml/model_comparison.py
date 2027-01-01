"""Regole, modelli piccoli e reti fino a un milione di parametri, a confronto.

  model_comparison.py select [compito ...]   validazione incrociata su DEV: sceglie gli iperparametri
  model_comparison.py curves   curve di apprendimento su DEV, con i valori congelati
  model_comparison.py dev      tutte le metriche su DEV, con i valori congelati
  model_comparison.py test     apre il TEST, una volta sola
  model_comparison.py reports  descrizione dei report diagnostici (SENSE_DIAG_DIR)

DEV: visite comparse entro il 19/12/2026. TEST: dal 20/12 in poi. Il piano
congelato è in docs/model-comparison.md. Servono SENSE_EVENTS_V2 e SENSE_ML_OUT.
"""
import json, os, pathlib, sys, time, warnings
os.environ.setdefault('OMP_NUM_THREADS', '1')  # un thread: il portatile è condiviso
import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from common import SEED, boot, fmt, folds, load, open_test, save
from nets import LAYERS, REGS, Net
from tasks import TASKS, build, matrix

warnings.filterwarnings('ignore')
SPLIT = '2026-12-20'
LO = 1e-3
SEEDS = tuple(range(5))
FRACTIONS = (.06, .12, .25, .5, 1.)
SIZES = tuple(LAYERS)
GRID = {
    'logistic': (.01, .1, 1.),                                  # C
    'boosted trees': ((2, 60, .05), (3, 80, .05), (3, 250, .03)),  # profondità, alberi, passo
    **{f'net {s:,}': tuple(range(len(REGS))) for s in SIZES},   # indice in REGS
}
# Scelti con `select` su DEV prima di aprire il TEST. vs = avversario semplice
# della rete; net = taglia candidata, una sola per compito.
FROZEN = {
    'quick_ok': dict(h={'logistic': .1, 'boosted trees': (3, 250, .03), 'net 1,000': 2, 'net 10,000': 2, 'net 100,000': 0, 'net 1,000,000': 2}, vs='boosted trees', net='net 1,000,000'),
    'quick_bad': dict(h={'logistic': .01, 'boosted trees': (3, 80, .05), 'net 1,000': 0, 'net 10,000': 0, 'net 100,000': 0, 'net 1,000,000': 2}, vs='boosted trees', net='net 1,000'),
    'guided_done': dict(h={'logistic': .01, 'boosted trees': (3, 80, .05), 'net 1,000': 2, 'net 10,000': 2, 'net 100,000': 2, 'net 1,000,000': 1}, vs='boosted trees', net='net 1,000,000'),
    'next_pass': dict(h={'logistic': .01, 'boosted trees': (3, 250, .03), 'net 1,000': 1, 'net 10,000': 2, 'net 100,000': 2, 'net 1,000,000': 2}, vs='boosted trees', net='net 1,000,000'),
    'blocked': dict(h={'logistic': .1, 'boosted trees': (3, 250, .03), 'net 1,000': 1, 'net 10,000': 2, 'net 100,000': 2, 'net 1,000,000': 2}, vs='boosted trees', net='net 1,000,000'),
}


class Table:
    """Frequenze per cella, strette verso la cella più larga e poi la media."""
    def fit(self, rows, y, m=10):
        self.p, self.t, self.m = y.mean(), {}, m
        for r, v in zip(rows, y):
            for j in range(1, len(r['key']) + 1):
                a = self.t.setdefault(r['key'][:j], [0., 0]); a[0] += v; a[1] += 1
        return self

    def predict(self, rows):
        out = []
        for r in rows:
            p = self.p
            for j in range(1, len(r['key']) + 1):
                a = self.t.get(r['key'][:j], (0., 0)); p = (a[0] + self.m * p) / (a[1] + self.m)
            out.append(p)
        return np.array(out)


def sk(name, h):
    if name == 'logistic': return make_pipeline(SimpleImputer(strategy='median'), StandardScaler(), LogisticRegression(C=h, max_iter=3000))
    d, n, lr = h
    return HistGradientBoostingClassifier(max_depth=d, max_iter=n, learning_rate=lr, l2_regularization=5, min_samples_leaf=20, early_stopping=False, random_state=SEED)


def predict(name, h, tr, te, seeds=SEEDS, members=False):
    """Addestra su tr e prevede te. members: anche le singole reti."""
    X, y, g, names = matrix(tr); Z = matrix(te, names)[0]
    if name == 'base rate': p = np.full(len(te), y.mean())
    elif name == 'table': p = Table().fit(tr, y).predict(te)
    elif name.startswith('net'):
        m = Net(int(name[4:].replace(',', '')), REGS[h], seeds).fit(X, y, g); q = m.members(Z)
        return (q.mean(0), q) if members else q.mean(0)
    else: p = sk(name, h).fit(X, y).predict_proba(Z)[:, 1]
    return (p, None) if members else p


def cv(rows, name, h, seeds=SEEDS, frac=1., rep=0, members=False):
    """Previsioni fuori piega; frac sottocampiona le VISITE di addestramento."""
    g = np.array([r['sid'] for r in rows]); f = folds(list(g)); out = np.zeros(len(rows)); mem = np.zeros((len(seeds), len(rows)))
    for k in range(5):
        u = np.unique(g[f != k])
        keep = set(np.random.default_rng([SEED, k, rep]).permutation(u)[:max(8, round(frac * len(u)))])
        tr = [r for r, j in zip(rows, f) if j != k and r['sid'] in keep]; te = [r for r, j in zip(rows, f) if j == k]
        if len({r['y'] for r in tr}) < 2: out[f == k] = np.mean([r['y'] for r in tr]); continue
        out[f == k], q = predict(name, h, tr, te, seeds, True)
        if q is not None: mem[:, f == k] = q
    return (out, mem) if members else out


def ll(y, p):
    p = np.clip(p, LO, 1 - LO); return -(y * np.log(p) + (1 - y) * np.log(1 - p))


def auc_ci(y, p, g, n=1000):
    ix = [np.flatnonzero(g == s) for s in np.unique(g)]; r = np.random.default_rng(SEED); b = []
    for _ in range(n):
        i = np.concatenate([ix[j] for j in r.integers(0, len(ix), len(ix))])
        if 0 < y[i].sum() < len(i): b.append(roc_auc_score(y[i], p[i]))
    return (float(roc_auc_score(y, p)), *map(float, np.percentile(b, [2.5, 97.5])))


def calibration(y, p):
    """ECE a 10 fasce; intercetta e pendenza di y sul logit di p (ideale 0 e 1)."""
    b = np.minimum((p * 10).astype(int), 9); e = sum(abs(p[b == k].mean() - y[b == k].mean()) * (b == k).mean() for k in set(b))
    z = np.log(np.clip(p, LO, 1 - LO) / (1 - np.clip(p, LO, 1 - LO)))
    if z.std() < 1e-6: return dict(ece=float(e), slope=None, intercept=None)
    m = LogisticRegression(C=1e6, max_iter=2000).fit(z[:, None], y)
    return dict(ece=float(e), slope=float(m.coef_[0, 0]), intercept=float(m.intercept_[0]))


def effect(y, p, ref, g, task):
    """Uso pratico: avvisare prima quando l'evento da evitare è probabile almeno `at`
    (o quando il successo è previsto sotto `at`). Il beneficio netto conta un avviso
    giusto 1 e uno sbagliato −w; w viene dalla soglia, come nelle curve di decisione."""
    t = TASKS[task]; ev = y if t['alarm'] else 1 - y
    q = lambda x: x if t['alarm'] else 1 - x
    at = t['at'] if t['alarm'] else 1 - t['at']; w = at / (1 - at)
    nb = lambda x: (q(x) >= at) * np.where(ev == 1, 1, -w) * 100.
    on = q(p) >= at
    return dict(warned=float(on.mean()), right=float(ev[on].mean()) if on.any() else None, caught=float(ev[on].sum() / max(ev.sum(), 1)),
                per100=boot(nb(p), g), vs_table=boot(nb(p) - nb(ref), g))


def report(task, rows, P, M, ref_net=None):
    y = np.array([r['y'] for r in rows]); g = np.array([r['sid'] for r in rows]); L = {n: ll(y, p) for n, p in P.items()}; out = {}
    f = FROZEN[task]; print(f"\n## {task}: {len(y)} righe, {len(set(g))} visite, y={y.mean():.3f} ({int(min(y.sum(), len(y) - y.sum()))} casi rari)")
    for n, p in P.items():
        o = out[n] = dict(logloss=boot(L[n], g), vs_table=boot(L[n] - L['table'], g), vs_simple=boot(L[n] - L[f['vs']], g), auc=auc_ci(y, p, g),
                          brier=float(((p - y) ** 2).mean()), **calibration(y, p), effect=effect(y, p, P['table'], g, task))
        if M.get(n) is not None: s = [float(ll(y, q).mean()) for q in M[n]]; o['seed_logloss'] = (min(s), max(s))
        e = o['effect']; sl = '  -  ' if o['slope'] is None else f"{o['slope']:.2f}"
        print(f"{n:14s} ll {fmt(o['logloss'])} vs tab {fmt(o['vs_table'])} vs {f['vs'][:5]} {fmt(o['vs_simple'])} AUC {fmt(o['auc'], 2)} ECE {o['ece']:.3f} pend {sl}"
              f" | avvisi {e['warned']:.3f} giusti {e['right'] if e['right'] is None else round(e['right'], 2)} presi {e['caught']:.2f} netto/100 {fmt(e['per100'], 1)} vs tab {fmt(e['vs_table'], 1)}"
              + (f" semi {o['seed_logloss'][0]:.3f}-{o['seed_logloss'][1]:.3f}" if 'seed_logloss' in o else ''))
    # Confronto principale, con correzione di Bonferroni sui cinque compiti (99%).
    d = L[f['net']] - L[f['vs']]; out['primary'] = dict(net=f['net'], vs=f['vs'], d95=boot(d, g), d99=boot99(d, g))
    print('   PRINCIPALE', f['net'], 'meno', f['vs'], fmt(out['primary']['d95']), ' 99%:', fmt(out['primary']['d99']))
    return dict(rows=len(y), visits=len(set(g)), y=float(y.mean()), models=out)


def boot99(v, g, n=20000):
    g = np.asarray(g); ix = [np.flatnonzero(g == s) for s in np.unique(g)]; s = np.array([v[i].sum() for i in ix]); c = np.array([len(i) for i in ix]); r = np.random.default_rng(SEED)
    b = np.concatenate([(lambda d: s[d].sum(1) / c[d].sum(1))(r.integers(0, len(ix), (1000, len(ix)))) for _ in range(n // 1000)])
    return (float(v.mean()), *map(float, np.percentile(b, [.5, 99.5])))


ORDER = ['base rate', 'table', *GRID]
CURVE = ['table', 'logistic', 'boosted trees', 'net 1,000', 'net 1,000,000']


def select(T):
    """Per ogni famiglia l'iperparametro con la log loss fuori piega più bassa (reti: 2 semi)."""
    res = {}
    for task, rows in T.items():
        y = matrix(rows)[1]; best = {}
        for n, grid in GRID.items():
            s = [float(ll(y, cv(rows, n, h, seeds=(0, 1))).mean()) for h in grid]; i = int(np.argmin(s)); best[n] = (s[i], grid[i]); print(task, n, [round(x, 4) for x in s], '->', grid[i], flush=True)
        simple = {'table': float(ll(y, cv(rows, 'table', None)).mean()), **{n: best[n][0] for n in ('logistic', 'boosted trees')}}
        net = min((n for n in best if n.startswith('net')), key=lambda n: best[n][0])
        res[task] = dict(h={n: b[1] for n, b in best.items()}, vs=min(simple, key=simple.get), net=net); print('  ', task, res[task], simple, flush=True)
    save('select.json', res); return res


def curves(T):
    """Log loss fuori piega per numero di visite di addestramento. Salva anche le
    perdite riga per riga (fuori da git) per il bootstrap dell'estrapolazione."""
    out, raw = {}, {}
    for task, rows in T.items():
        y, g = matrix(rows)[1:3]; nv = len(set(g)) * .8; out[task] = {}
        for n in CURVE:
            h = FROZEN[task]['h'].get(n); L = []
            for fr in FRACTIONS:
                reps = range(1 if fr == 1 or n == 'net 1,000,000' else 3); L.append(np.mean([ll(y, cv(rows, n, h, seeds=(0, 1), frac=fr, rep=r)) for r in reps], 0))
            raw[f'{task}|{n}'] = np.array(L); out[task][n] = [boot(x, g) for x in L]
            print(f"{task:12s} {n:14s}", ' '.join(f'{round(fr * nv)}:{x.mean():.3f}' for fr, x in zip(FRACTIONS, L)), flush=True)
        raw[f'{task}|g'] = g
    save('curves.json', dict(fractions=FRACTIONS, out=out)); from common import paths
    np.savez(paths()[1] / 'curves-raw.npz', **raw)


def extrapolate():
    """Curva L(n)=a+b·n^-c per famiglia; quante visite perché la rete raggiunga il
    modello semplice. L'incertezza è un bootstrap per visita delle perdite, non
    copre l'errore di forma della curva né i cambi di prodotto."""
    from common import paths
    from scipy.optimize import nnls
    D = np.load(paths()[1] / 'curves-raw.npz'); cs = np.linspace(.2, 1.5, 27); out = {}
    def law(n, L):
        best = None
        for c in cs:
            (a, b), e = nnls(np.c_[np.ones(len(n)), n ** -c], L)
            if best is None or e < best[0]: best = (e, a, b, c)
        return best[1:]
    at = lambda f, n: f[0] + f[1] * n ** -f[2]
    grid = np.geomspace(1, 1000, 200)
    for task in TASKS:
        g = D[f'{task}|g']; ix = [np.flatnonzero(g == s) for s in np.unique(g)]; nv = len(ix) * .8; n = np.array(FRACTIONS) * nv
        S = {m: np.array([[x[i].sum() for i in ix] for x in D[f'{task}|{m}']]) for m in CURVE}; c = np.array([len(i) for i in ix]); r = np.random.default_rng(SEED)
        vs, big = FROZEN[task]['vs'], FROZEN[task]['net']; rows = {b: [] for b in (big, 'net 1,000,000')}; gain = []
        for j in range(400):
            d = np.arange(len(ix)) if j == 0 else r.integers(0, len(ix), len(ix)); F = {m: law(n, S[m][:, d].sum(1) / c[d].sum()) for m in {vs, *rows}}
            for b in rows:
                k = np.flatnonzero(at(F[b], nv * grid) < at(F[vs], nv * grid)); rows[b].append(grid[k[0]] if len(k) else np.inf)
            gain.append([at(F[vs], nv) - at(F[vs], 10 * nv), at(F[big], nv) - at(F[big], 10 * nv), at(F[big], 10 * nv) - at(F[vs], 10 * nv)])
        out[task] = dict(visits=nv, vs=vs, gain10x=[[float(x) for x in (np.array(gain)[0, i], *np.percentile(np.array(gain)[1:, i], [2.5, 97.5]))] for i in range(3)],
                         cross={b: dict(point=float(v[0]), now=float(np.mean(np.array(v) <= 1)), by10=float(np.mean(np.array(v) <= 10)), by100=float(np.mean(np.array(v) <= 100)), never=float(np.mean(np.isinf(v)))) for b, v in rows.items()})
        print(task, json.dumps(out[task]))
    save('extrapolate.json', out)


def reports():
    """Solo descrizione: 25 report non bastano per un modello."""
    d = pathlib.Path(os.environ['SENSE_DIAG_DIR']); R = [json.loads(p.read_text()) for p in sorted(d.glob('*.json'))]
    q = [e['event'] for r in R for e in r['events'] if e['type'] == 'calib' and e['event']['type'] in ('quick', 'guided')]
    rows = [len(r['trace']) for r in R]; n = [x['n'] for r in R for x in r['trace']]
    print(f"{len(R)} report, {sum(rows)} righe a 1 Hz (mediana {int(np.median(rows))} s per report), {len(q)} calibrazioni: "
          f"{sum(e['type'] == 'quick' for e in q)} Quick, {sum(e['type'] == 'guided' for e in q)} Guided; report HID riassunti in ogni riga: mediana {int(np.median(n))}")


def main():
    mode = sys.argv[1]; t0 = time.time()
    if mode == 'reports': return reports()
    if mode == 'extrapolate': return extrapolate()
    T = build(load('dev', SPLIT))
    if sys.argv[2:] and mode != 'test': T = {k: T[k] for k in sys.argv[2:]}  # solo alcuni compiti
    if mode == 'select': select(T)
    elif mode == 'curves': curves(T); extrapolate()
    else:
        E = T if mode == 'dev' else build(open_test('model-comparison', SPLIT)); out = {}
        for task, rows in E.items():
            P, M = {}, {}
            for n in ORDER:
                h = FROZEN[task]['h'].get(n)
                P[n], M[n] = cv(rows, n, h, members=True) if mode == 'dev' else predict(n, h, T[task], rows, members=True)
                if not n.startswith('net'): M[n] = None
            out[task] = report(task, rows, P, M)
        save(f'model-comparison-{mode}.json', out)
    print(f'{time.time() - t0:.0f} s')


if __name__ == '__main__':
    main()
