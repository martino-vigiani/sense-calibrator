"""Esperimento A: prevedere l'esito delle azioni dallo stato.

A1  Quick da uno stato noto: arriva entro un passo?
A2  Quick contro Guided sotto il 15%: un modello che instrada batte la regola
    fissa "sempre Quick"? (stima doppiamente robusta; dati osservazionali)
A3  Dopo una passata non centrata: la prossima arriva entro un passo? E quali
    passate conveniva NON fare?

Uso: actions.py dev | test
"""
import sys, warnings
import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.neural_network import MLPClassifier
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from common import OK, SEED, boot, fmt, folds, load, open_test, save

warnings.filterwarnings('ignore')
BOARDS = ['BDM-010', 'BDM-020', 'BDM-030', 'BDM-040', 'BDM-050', 'BDM-060M', 'BDM-060R', 'BDM-060X']
BINS = [1.2, 1.25, 2.5, 5, 10, 15, 1e9]
good = lambda e: bool(e['committed'] and e['after'] and max(e['after']) <= OK)


def off_feats(off, axes):
    a = np.zeros(4) if not axes else np.array(axes, float).ravel() / 2
    w, b = max(off), min(off)
    return [np.log(w), np.log(b), float(off[0] >= off[1]), *(np.sign(a) * np.log1p(np.abs(a))),
            *np.log1p(np.abs(a)), float(axes is not None)]


def board_feats(b):
    return [float(b == x) for x in BOARDS]


def starts(visits):
    """Partenze con misura iniziale, sopra un passo e sotto il 15%."""
    rows = []
    for sid, v in visits.items():
        nq = ng = nr = 0; last = None; sig = 0.
        for e in v:
            if e['type'] == 'range': nr += e['committed']
            if e['type'] not in ('quick', 'guided'): continue
            b = e['before']
            if b and OK < max(b) < 15 and e['outcome'] not in ('already-centered', 'preflight'):
                lf = [0.] * 5
                if last:
                    la = max(last['after']) if last['after'] else 0
                    lf = [1., float(good(last)), np.log1p(la), float(last['type'] == 'quick'),
                          float(last['type'] == 'quick' and last['outcome'] in ('residual', 'residual-deterministic', 'worn'))]
                rows.append(dict(sid=sid, a=e['type'], y=float(good(e)), off=max(b), board=e['board'],
                                 open=float(e['needsPowerCycle']), bad=float(bool(e['after']) and max(e['after']) >= 15),
                                 prevfail=bool(last and last['type'] == 'quick' and last['committed'] and not good(last)),
                                 x=off_feats(b, e.get('beforeAxes')) + board_feats(e['board']) + lf + [np.log1p(nq), np.log1p(ng), np.log1p(nr), sig]))
            if e['type'] == 'quick' and e['committed']: nq += 1
            if e['type'] == 'guided': ng += 1
            if e.get('afterAxes'):
                (lx, ly), _ = e['afterAxes']
                if lx <= -8 and abs(ly) <= 2: sig = 1.
            if e['committed'] or e['outcome'] != 'preflight': last = e
    return rows


def transitions(visits):
    """Passate consecutive verificate della stessa corsa Quick."""
    rows = []
    for sid, v in visits.items():
        for e in v:
            if e['type'] != 'quick' or not e.get('passAxes'): continue
            P, A = e['passes'], e['passAxes']
            for k in range(len(P) - 1):
                if None in (P[k], P[k + 1]) or A[k] is None: continue
                off = [np.hypot(*s) / 2 * 100 / 127.5 for s in A[k]]
                prev = P[k - 1] if k and P[k - 1] is not None else None
                rows.append(dict(sid=sid, y=float(P[k + 1] <= OK), off=P[k], board=e['board'],
                                 worse=float(P[k + 1] - P[k] > .8), bad=float(P[k + 1] >= 15), gain=P[k] - P[k + 1], final=e['after'] and max(e['after']), run=(sid, e['seq']), k=k,
                                 x=off_feats(off, A[k]) + board_feats(e['board']) +
                                 [k, float(prev is not None), 0. if prev is None else np.log(P[k] / prev), np.log(max(e['before'] or [1.]))]))
    return rows


class Rate:
    def fit(s, X, y, R): s.p = y.mean(); return s
    def predict(s, X, R): return np.full(len(R), s.p)


class Table:
    """Tabella scheda x fascia di offset, con contrazione verso fascia e media."""
    def __init__(s, board, prev=False): s.board = board; s.prev = prev
    def key(s, r): return (int(np.searchsorted(BINS, r['off'])), s.prev and r.get('prevfail', False))
    def fit(s, X, y, R):
        s.m = y.mean(); s.t = {}
        for r, v in zip(R, y):
            for k in ((s.key(r),), (s.key(r), r['board'])):
                a = s.t.setdefault(k, [0, 0]); a[0] += v; a[1] += 1
        return s
    def predict(s, X, R, m=10):
        o = []
        for r in R:
            a = s.t.get((s.key(r),), [0, 0]); p = (a[0] + m * s.m) / (a[1] + m)
            if s.board:
                b = s.t.get((s.key(r), r['board']), [0, 0]); p = (b[0] + m * p) / (b[1] + m)
            o.append(p)
        return np.array(o)


class Sk:
    def __init__(s, *mk): s.mk = mk
    def fit(s, X, y, R): s.m = [f().fit(X, y) for f in s.mk]; return s
    def predict(s, X, R): return np.mean([m.predict_proba(X)[:, 1] for m in s.m], 0)


MODELS = {
    'base rate': Rate,
    'offset table': lambda: Table(False),
    'board x offset table': lambda: Table(True),
    'offset x last Quick failed': lambda: Table(False, True),
    'logistic': lambda: Sk(lambda: make_pipeline(StandardScaler(), LogisticRegression(C=.1, max_iter=2000))),
    'boosted trees': lambda: Sk(lambda: HistGradientBoostingClassifier(max_depth=3, learning_rate=.05, max_iter=80, l2_regularization=5, min_samples_leaf=20, random_state=SEED)),
    'neural net (MLP 16)': lambda: Sk(*[lambda i=i: make_pipeline(StandardScaler(), MLPClassifier((16,), alpha=3, max_iter=400, early_stopping=True, n_iter_no_change=20, random_state=SEED + i)) for i in range(5)]),
}
mat = lambda R: (np.array([r['x'] for r in R], float), np.array([r['y'] for r in R]))


def cv(R, make, seed=SEED):
    X, y = mat(R); f = folds([r['sid'] for r in R], seed=seed); p = np.zeros(len(R))
    for k in range(5):
        tr, te = np.flatnonzero(f != k), np.flatnonzero(f == k)
        p[te] = make().fit(X[tr], y[tr], [R[i] for i in tr]).predict(X[te], [R[i] for i in te])
    return p


def fit_predict(tr, te, make):
    X, y = mat(tr); Z, _ = mat(te)
    return make().fit(X, y, tr).predict(Z, te)


def auc(y, p):
    return float('nan') if len(set(y)) < 2 else roc_auc_score(y, p)


def report(R, P, title, ref='offset x last Quick failed'):
    y = np.array([r['y'] for r in R]); g = np.array([r['sid'] for r in R]); out = {}
    print(f'\n## {title}: {len(R)} casi, {len(set(g))} visite, successo {y.mean():.3f}')
    ll = {n: -(y * np.log(np.clip(p, 1e-3, 1)) + (1 - y) * np.log(np.clip(1 - p, 1e-3, 1))) for n, p in P.items()}
    for n, p in P.items():
        bins = np.minimum((p * 10).astype(int), 9)
        ece = sum(abs(p[bins == b].mean() - y[bins == b].mean()) * (bins == b).mean() for b in set(bins))
        r = np.random.default_rng(SEED); u = np.unique(g); ix = {s: np.flatnonzero(g == s) for s in u}; bs = []
        for _ in range(400):
            i = np.concatenate([ix[s] for s in r.choice(u, len(u))]); bs.append(auc(y[i], p[i]))
        out[n] = dict(logloss=boot(ll[n], g), d=boot(ll[n] - ll[ref], g), brier=float(((p - y) ** 2).mean()),
                      auc=(auc(y, p), *np.nanpercentile(bs, [2.5, 97.5]).tolist()), ece=float(ece))
        o = out[n]
        print(f"{n:22s} logloss {o['logloss'][0]:.3f}  vs tabella {fmt(o['d'])}  AUC {fmt(o['auc'])}  Brier {o['brier']:.3f}  ECE {o['ece']:.3f}")
    return out


def tail(R, p, title):
    """A1: quante partenze si possono dichiarare 'probabilmente inutile'?"""
    y = np.array([r['y'] for r in R])
    for t in (.3, .5):
        m = p < t
        print(f'  {title}: previsti sotto {t}: {m.sum()} su {len(R)}, falliti davvero {1 - y[m].mean() if m.any() else float("nan"):.2f}')


def router(R, Q, title):
    """A2. Q = {modello: (p_quick, p_guided)}, e = propensione stimata a Quick.
    Valore doppiamente robusto di ogni politica. L'esito mancante (sessione
    lasciata aperta) vale fallimento."""
    y = np.array([r['y'] for r in R]); a = np.array([r['a'] == 'quick' for r in R]); g = [r['sid'] for r in R]
    qq, qg, e = Q
    e = np.clip(e, .05, .95)
    dq = qq['ref'] + a * (y - qq['ref']) / e
    dg = qg['ref'] + (~a) * (y - qg['ref']) / (1 - e)
    print(f'\n## A2 {title}: {len(R)} scelte ({a.sum()} Quick {y[a].mean():.3f}, {(~a).sum()} Guided {y[~a].mean():.3f})')
    out = dict(observed=boot(y, g), quick=boot(dq, g), guided=boot(dg, g))
    print('  osservato', fmt(out['observed']), ' sempre Quick', fmt(out['quick']), ' sempre Guided', fmt(out['guided']))
    for n in qq:
        if n == 'ref': continue
        pick = qg[n] > qq[n]
        out[n] = dict(value=boot(np.where(pick, dg, dq), g), delta=boot(np.where(pick, dg - dq, 0), g), guided=float(pick.mean()))
        print(f"  {n:20s} manda a Guided {pick.mean():.3f}  valore {fmt(out[n]['value'])}  meno sempre Quick {fmt(out[n]['delta'])}")
    return out


def router_preds(tr, te):
    out = [{}, {}]
    for n in ('logistic', 'boosted trees', 'neural net (MLP 16)'):
        for i, act in enumerate(('quick', 'guided')):
            out[i][n] = fit_predict([r for r in tr if r['a'] == act], te, MODELS[n])
    for i in (0, 1): out[i]['ref'] = out[i]['logistic']
    prop = [dict(r, y=float(r['a'] == 'quick')) for r in tr]
    return out[0], out[1], fit_predict(prop, te, MODELS['logistic'])


def harm(R, p, title):
    """A3: fermarsi prima quando la prossima passata promette poco. Si giudica
    sul risultato FINALE della corsa: fermandosi alla prima passata sotto
    soglia resta quella, invece di ciò che le passate successive hanno dato."""
    runs = {}
    for r, q in zip(R, p):
        if r['final']: runs.setdefault(r['run'], []).append((r['k'], q, r['off'], r['final'], r['sid']))
    out = {}
    for t in (.1, .2):
        d, g, lost, saved = [], [], 0, 0
        for v in runs.values():
            hit = next((x for x in sorted(v) if x[1] < t), None)
            if hit is None: continue
            _, _, off, fin, sid = hit
            d.append(np.clip(off - fin, -5, 5)); g.append(sid); lost += fin <= OK; saved += fin - off > .8
        if len(set(g)) > 1:
            out[t] = dict(n=len(d), lost=int(lost), saved=int(saved), gain=boot(d, g))
            print(f"  {title}, stop se P<{t}: {len(d)} corse fermate su {len(runs)}, centraggi persi {lost}, peggioramenti >0.8 evitati {saved}, "
                  f"punti persi in media (tagliati a 5) {fmt(out[t]['gain'],2)}")
    return out


def main():
    mode = sys.argv[1]; dv = load('dev'); out = {}
    tr = starts(dv); tq = [r for r in tr if r['a'] == 'quick']; tt = transitions(dv)
    if mode == 'dev':
        ev, eq, et = tr, tq, tt
        P1 = {n: cv(tq, m) for n, m in MODELS.items()}; P3 = {n: cv(tt, m) for n, m in MODELS.items()}
        f = folds([r['sid'] for r in tr]); parts = [router_preds([r for r, k in zip(tr, f) if k != j], [r for r, k in zip(tr, f) if k == j]) for j in range(5)]
        order = np.argsort(np.concatenate([np.flatnonzero(f == j) for j in range(5)]))
        cat = lambda i: {n: np.concatenate([p[i][n] for p in parts])[order] for n in parts[0][i]}
        Q = (cat(0), cat(1), np.concatenate([p[2] for p in parts])[order])
    else:
        t = open_test('actions'); ev = starts(t); eq = [r for r in ev if r['a'] == 'quick']; et = transitions(t)
        P1 = {n: fit_predict(tq, eq, m) for n, m in MODELS.items()}; P3 = {n: fit_predict(tt, et, m) for n, m in MODELS.items()}
        Q = router_preds(tr, ev)
    out['A1'] = report(eq, P1, 'A1 Quick entro un passo'); [tail(eq, P1[n], n) for n in ('offset x last Quick failed', 'logistic', 'boosted trees')]
    i = [j for j, r in enumerate(eq) if r['prevfail']]
    if len(i) > 20: out['A1f'] = report([eq[j] for j in i], {n: p[i] for n, p in P1.items()}, 'A1 solo dopo un Quick non riuscito')
    out['A2'] = router(ev, Q, mode)
    out['A3'] = report(et, P3, 'A3 prossima passata entro un passo'); out['harm'] = {n: harm(et, P3[n], n) for n in ('offset table', 'logistic', 'boosted trees')}
    save(f'actions-{mode}.json', out)


if __name__ == '__main__':
    main()
