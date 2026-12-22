"""Esperimento C: dai primi K rilasci si può dire presto quanto è largo il
gioco dello stick? Due uscite: la zona morta che copre il 90% dei rilasci
futuri, e se un centro migliore può bastare o no.

"Usura" qui è solo una definizione operativa (la telemetria non dice lo stato
dell'hardware): lo stick si ferma di solito oltre un passo dal PROPRIO centro.

Uso: spread.py dev | test
"""
import sys
import numpy as np
from sklearn.ensemble import GradientBoostingRegressor
from sklearn.linear_model import LogisticRegression, QuantileRegressor
from sklearn.metrics import roc_auc_score
from common import SEED, STEP, boot, fmt, folds, load, open_test, save
from landing_center import K, norm, sequences

Q = .9
MIN = 4  # rilasci futuri minimi


def feats(p):
    h = p[:K]; d0 = np.sort(norm(h)); dm = norm(h - np.median(h, 0))
    return [np.log1p(d0[-1]), np.log1p(d0.mean()), np.log1p(dm.mean()), np.log1p(dm.max())]


def expand(S):
    X = np.concatenate([[feats(s['p'])] * len(s['p'][K:]) for s in S]); y = np.concatenate([norm(s['p'][K:]) for s in S])
    return X, y, np.concatenate([[1 / len(s['p'][K:])] * len(s['p'][K:]) for s in S])


def wq(v, w, q):
    o = np.argsort(v); c = np.cumsum(w[o]) / w.sum(); return v[o][np.searchsorted(c, q)]


def fit(tr):
    X, y, w = expand(tr)
    glob = wq(y, w, Q)
    mx = np.array([norm(s['p'][:K]).max() for s in tr])
    cs = np.linspace(.3, 4, 75); pin = lambda f: sum((np.maximum(Q * (norm(s['p'][K:]) - f(s['p'])), (Q - 1) * (norm(s['p'][K:]) - f(s['p'])))).mean() for s in tr)
    c = min(cs, key=lambda c: pin(lambda p: c * norm(p[:K]).max()))
    ab = min(((a, b) for a in np.linspace(0, 8, 17) for b in np.linspace(0, 2, 11)), key=lambda t: pin(lambda p: t[0] + t[1] * norm(p[:K]).max()))
    lin = QuantileRegressor(quantile=Q, alpha=.001).fit(np.expm1(X), y, sample_weight=w)
    gb = GradientBoostingRegressor(loss='quantile', alpha=Q, n_estimators=60, max_depth=2, learning_rate=.05, min_samples_leaf=60, random_state=SEED).fit(X, y, sample_weight=w)
    return {'one deadzone for all': lambda p: glob, 'c x max of 4': lambda p: c * norm(p[:K]).max(), 'a + b x max of 4': lambda p: ab[0] + ab[1] * norm(p[:K]).max(),
            'quantile regression': lambda p: lin.predict(np.expm1([feats(p)]))[0], 'boosted quantile': lambda p: gb.predict([feats(p)])[0]}


def label(s):
    f = s['p'][K:]; return float(np.median(norm(f - np.median(f, 0))) > STEP)


def report(S, P, W, title):
    g = [s['sid'] for s in S]; out = {}
    print(f'\n## {title}: {len(S)} stick, {len(set(g))} visite')
    D = [norm(s['p'][K:]) for s in S]
    pin = {n: np.array([np.maximum(Q * (d - r), (Q - 1) * (d - r)).mean() for d, r in zip(D, v)]) for n, v in P.items()}
    for n, v in P.items():
        out[n] = dict(cover=boot([(d <= r).mean() for d, r in zip(D, v)], g), width=float(np.mean(v)), med=float(np.median(v)),
                      pinball=boot(pin[n], g), d=boot(pin[n] - pin['one deadzone for all'], g), simple=boot(pin[n] - pin['a + b x max of 4'], g))
        o = out[n]; print(f"{n:22s} copertura {fmt(o['cover'])}  raggio medio {o['width']:.2f} LSB (mediano {o['med']:.2f})  pinball {fmt(o['pinball'])}  vs unica {fmt(o['d'])}  vs a+b·max {fmt(o['simple'])}")
    y = np.array([label(s) for s in S]); print(f'  gioco largo: {y.mean():.3f}')
    for n, v in W.items():
        r = np.random.default_rng(SEED); u = np.unique(g); ga = np.array(g); b = []
        for _ in range(1000):
            i = np.concatenate([np.flatnonzero(ga == x) for x in r.choice(u, len(u))])
            if len(set(y[i])) > 1: b.append(roc_auc_score(y[i], v[i]))
        out['wide ' + n] = (roc_auc_score(y, v), *np.percentile(b, [2.5, 97.5]).tolist()); print(f"  AUC gioco largo, {n}: {fmt(out['wide ' + n])}")
    sp = W['spread of 4']; 
    for t in (1.5, 2.5): m = sp > t; print(f'  spread>{t}: {m.sum()} stick, davvero largo {y[m].mean() if m.any() else 0:.2f}')
    return out


def main():
    mode = sys.argv[1]; pick = lambda v: [s for s in sequences(v) if len(s['p']) >= K + MIN]
    dev = pick(load('dev')); sp = lambda S: np.array([np.mean(norm(s['p'][:K] - np.median(s['p'][:K], 0))) for s in S])
    lr = lambda tr: LogisticRegression().fit([feats(s['p']) for s in tr], [label(s) for s in tr])
    if mode == 'dev':
        f = folds([s['sid'] for s in dev]); P = {}; W = np.zeros(len(dev))
        for j in range(5):
            tr = [s for s, k in zip(dev, f) if k != j]; i = np.flatnonzero(f == j)
            for n, m in fit(tr).items(): P.setdefault(n, np.zeros(len(dev)))[i] = [m(dev[x]['p']) for x in i]
            W[i] = lr(tr).predict_proba([feats(dev[x]['p']) for x in i])[:, 1]
        S = dev
    else:
        S = pick(open_test('spread')); P = {n: np.array([m(s['p']) for s in S]) for n, m in fit(dev).items()}
        W = lr(dev).predict_proba([feats(s['p']) for s in S])[:, 1]
    save(f'spread-{mode}.json', report(S, P, {'spread of 4': sp(S), 'logistic': W}, mode))


if __name__ == '__main__':
    main()
