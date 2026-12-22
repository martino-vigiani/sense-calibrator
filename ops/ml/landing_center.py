"""Esperimento B: quale punto di riposo devono rappresentare i 12 campioni?

Una calibrazione del centro trasla il frame: se si fosse calibrato col centro
stimato c, il rilascio futuro L si leggerebbe L - c. Il confronto fra stimatori
sulle stesse sequenze è quindi un controfattuale quasi senza confondimento
(ipotesi: il guadagno vicino al centro è ~1 e i rilasci non dipendono dalla
calibrazione). "zero" è ciò che Quick ha fatto davvero in quella visita.

Uso: landing_center.py dev | test
"""
import sys
import numpy as np
import torch
from common import SEED, LSB, STEP, boot, fmt, folds, load, open_test, save

K = 4            # rilasci osservati prima di stimare il centro (endpoint primario)
MIN_FUT = 3      # rilasci futuri minimi su cui giudicare
CAP = 8          # tetto di rilasci chiesti dalla regola di scelta
TOL = 1.0        # LSB: "lo stick si è fermato dove si ferma di solito"
torch.set_num_threads(2)
norm = lambda a: np.hypot(a[..., 0], a[..., 1])


def sequences(visits):
    """Una sequenza per visita, calibrazione e stick: rilasci in LSB dopo un
    Quick, senza Range, riavvii o riconnessioni in mezzo."""
    out = []
    for sid, v in visits.items():
        by_seq = {e['seq']: e for e in v}
        last = {}
        for e in v:
            if e['type'] == 'landing' and e['ref'] is not None:
                last[e['ref']] = e
        for ref, e in last.items():
            a = by_seq.get(ref)
            if not a or a['type'] != 'quick' or not a.get('afterAxes'):
                continue
            if set(e['opsSince'] or []) & {'range', 'power-cycle', 'reconnect'}:
                continue
            for i, s in enumerate(e['sticks']):
                if not s['recent'] or max(a['after']) >= 15:
                    continue
                p = np.array([r['axes'] for r in s['recent']], float) / 2
                out.append(dict(sid=sid, stick=i, board=e['board'], p=p, count=s['count']))
    return out


# ---- stimatori: f(primi K rilasci) -> centro. Il riposo di Quick è lo zero.
def robust(p, s0, r):
    """Mediana geometrica smussata con un'osservazione in più nello zero, di
    peso s0 (il riposo su cui Quick si è centrato è anch'esso un arrivo)."""
    c = np.median(p, 0)
    for _ in range(25):
        w = 1 / np.sqrt(norm(p - c) ** 2 + r * r)
        w0 = s0 / np.sqrt(norm(c) ** 2 + r * r)
        c = (w[:, None] * p).sum(0) / (w.sum() + w0)
    return c


def kalman(p, q, s0):
    """Centro che cammina a caso: q varianza del passo, s0 varianza iniziale,
    in unità della varianza di un singolo rilascio."""
    c, v = np.zeros(2), s0
    for z in p:
        v += q
        g = v / (v + 1)
        c, v = c + g * (z - c), (1 - g) * v
    return c


SIMPLE = {
    'zero (Quick today)': lambda p: np.zeros(2),
    'last landing': lambda p: p[-1],
    'mean': lambda p: p.mean(0),
    'median': lambda p: np.median(p, 0),
}


def loss(f, seqs, k):
    return np.array([norm(s['p'][k:] - f(s['p'][:k])).mean() for s in seqs])


def fit_robust(tr, k):
    grid = [(s0, r) for s0 in (0, .5, 1, 2) for r in (.5, 1, 2, 4)]
    b = min(grid, key=lambda g: loss(lambda p: robust(p, *g), tr, k).mean())
    return (lambda p: robust(p, *b)), b


def fit_kalman(tr, k):
    grid = [(q, s0) for q in (0, .03, .1, .3, 1) for s0 in (.3, 1, 3, 10, 100)]
    b = min(grid, key=lambda g: loss(lambda p: kalman(p, *g), tr, k).mean())
    return (lambda p: kalman(p, *b)), b


class Attn(torch.nn.Module):
    """Rete minuscola equivariante: pesa i K rilasci e lo zero e ne fa una media
    pesata. Vede solo distanze e ordine, quindi ruotare o ribaltare gli assi
    ruota l'uscita: con poche centinaia di sequenze è l'unica rete sensata."""
    def __init__(self, h=8):
        super().__init__()
        self.net = torch.nn.Sequential(torch.nn.Linear(5, h), torch.nn.Tanh(), torch.nn.Linear(h, 1))
        torch.nn.init.zeros_(self.net[2].weight)

    def forward(self, x, f):
        w = torch.softmax(self.net(f).squeeze(-1), 1)
        return (w[..., None] * x).sum(1)


def attn_inputs(P):
    P = np.asarray(P, float)
    n, k, _ = P.shape
    X = np.concatenate([np.zeros((n, 1, 2)), P], 1)
    d = norm(X - np.median(X, 1, keepdims=True))
    sc = np.median(d, 1, keepdims=True) + .5
    pos = np.broadcast_to(np.arange(k + 1) / k, d.shape)
    F = np.stack([d / sc, np.log1p(d), np.broadcast_to(np.log(sc), d.shape), pos,
                  np.broadcast_to(np.arange(k + 1) == 0, d.shape).astype(float)], -1)
    return torch.tensor(X, dtype=torch.float32), torch.tensor(F, dtype=torch.float32)


class Mlp(torch.nn.Module):
    """Rete libera di controllo: 2K coordinate -> centro, senza simmetrie."""
    def __init__(self, k, h=16):
        super().__init__()
        self.net = torch.nn.Sequential(torch.nn.Linear(2 * k, h), torch.nn.ReLU(), torch.nn.Linear(h, 2))

    def forward(self, x, f):
        return self.net(x[:, 1:].flatten(1) / 4) * 4


def fit_net(tr, k, kind, seeds=3, steps=400):
    X, F = attn_inputs([s['p'][:k] for s in tr])
    m = max(len(s['p']) for s in tr) - k
    Y = np.zeros((len(tr), m, 2)); M = np.zeros((len(tr), m))
    for i, s in enumerate(tr):
        f = s['p'][k:]; Y[i, :len(f)] = f; M[i, :len(f)] = 1 / len(f)
    Y, M = torch.tensor(Y, dtype=torch.float32), torch.tensor(M, dtype=torch.float32)
    nets = []
    for sd in range(seeds):
        torch.manual_seed(SEED + sd)
        net = Attn() if kind == 'attn' else Mlp(k)
        opt = torch.optim.AdamW(net.parameters(), 1e-2, weight_decay=1e-2 if kind == 'attn' else 1e-1)
        for _ in range(steps):
            x, y = X, Y
            if kind == 'mlp':  # aumento dei dati: segni e scambio degli assi
                sg = torch.randint(0, 2, (len(tr), 1, 2)) * 2. - 1
                x, y = X * sg, Y * sg
                if torch.rand(1) < .5: x, y = x.flip(-1), y.flip(-1)
            d = torch.sqrt(((y - net(x, F)[:, None]) ** 2).sum(-1) + 1e-3)
            l = (d * M).sum(1).mean()
            opt.zero_grad(); l.backward(); opt.step()
        nets.append(net.eval())

    def f(p):
        with torch.no_grad():
            x, g = attn_inputs(p[None])
            return np.mean([n(x, g)[0].numpy() for n in nets], 0)
    return f, sum(q.numel() for q in nets[0].parameters())


def fit_all(tr, k):
    return {**SIMPLE, 'robust + rest point': fit_robust(tr, k)[0], 'Kalman': fit_kalman(tr, k)[0],
            'neural, equivariant': fit_net(tr, k, 'attn')[0], 'neural, free MLP': fit_net(tr, k, 'mlp')[0]}


def score(preds, seqs, k, title):
    sid = [s['sid'] for s in seqs]
    base = np.array([norm(s['p'][k:]).mean() for s in seqs])
    med = np.array([norm(s['p'][k:] - c).mean() for s, c in zip(seqs, preds['median'])])
    print(f'\n## {title}: K={k}, {len(seqs)} stick, {len(set(sid))} visite')
    res = {}
    for name, cs in preds.items():
        D = [norm(s['p'][k:] - c) for s, c in zip(seqs, cs)]
        m = np.array([d.mean() for d in D])
        w = [(d <= STEP).mean() for d in D]
        q = [np.quantile(d, .9) for d in D]
        res[name] = dict(dist=boot(m, sid), vs_zero=boot(m - base, sid), vs_median=boot(m - med, sid),
                         within=boot(w, sid), p90=boot(q, sid, stat=np.median))
        r = res[name]
        print(f"{name:22s} dist {fmt(r['dist'],2)}  vs zero {fmt(r['vs_zero'],2)}  vs median {fmt(r['vs_median'],2)}"
              f"  entro 1 passo {fmt(r['within'])}  p90 mediano {fmt(r['p90'],2)}")
    return res


# ---- regola di scelta: si calibra quando lo stick si ferma dove si ferma di solito
def choose(p, first, cap, tol, est=lambda q: np.median(q, 0)):
    for m in range(first, min(cap, len(p)) + 1):
        if norm(p[m - 1] - est(p[:m])) <= tol:
            return m, True
    return min(cap, len(p)), False


def policy(seqs, first=3, cap=CAP, tol=TOL, title=''):
    use = [s for s in seqs if len(s['p']) >= cap + MIN_FUT]
    if not use: return None
    sid = [s['sid'] for s in use]
    A, Z, L, R, flick, found, WA, WZ = [], [], [], [], [], [], [], []
    for s in use:
        p = s['p']; m, ok = choose(p, first, cap, tol)
        fut = p[cap:]
        # Non trovato: la pagina non insiste, si resta alla calibrazione di oggi.
        da = norm(fut - p[m - 1]) if ok else norm(fut)
        A.append(da.mean()); Z.append(norm(fut).mean()); L.append(norm(fut - p[0]).mean())
        R.append(norm(fut - np.median(p[:cap], 0)).mean())
        WA.append((da <= STEP).mean()); WZ.append((norm(fut) <= STEP).mean())
        flick.append(m); found.append(ok)
    A, Z, L, R, WA, WZ = map(np.array, (A, Z, L, R, WA, WZ))
    res = dict(n=len(use), visits=len(set(sid)), chosen=boot(A, sid), zero=boot(Z, sid), first=boot(L, sid), ideal=boot(R, sid),
               delta=boot(A - Z, sid), within=boot(WA, sid), within0=boot(WZ, sid), dwithin=boot(WA - WZ, sid),
               worse=float((A - Z > 1).mean()), better=float((A - Z < -1).mean()),
               flicks=float(np.mean(flick)), found=float(np.mean(found)))
    print(f"\n### regola {title} first={first} tol={tol} cap={cap}: {res['n']} stick, {res['visits']} visite, "
          f"rilasci {res['flicks']:.1f}, trovata {res['found']:.2f}")
    print(f"  scelto {fmt(res['chosen'],2)}  Quick oggi {fmt(res['zero'],2)}  primo rilascio {fmt(res['first'],2)}  centro ideale stimato {fmt(res['ideal'],2)}")
    print(f"  differenza {fmt(res['delta'],2)}  entro 1 passo {fmt(res['within'])} contro {fmt(res['within0'])} (diff {fmt(res['dwithin'])})"
          f"  meglio di >1 LSB {res['better']:.2f}, peggio {res['worse']:.2f}")
    return res


def ceiling(seqs, k):
    """Soffitto: distanza dal miglior centro possibile per i rilasci futuri.
    Il centro è scelto lasciando fuori il rilascio che si giudica, sennò con
    3-5 punti l'oracolo si adatterebbe al proprio rumore. Più il passo di
    reticolo (±1/2 LSB per asse) che nessuna calibrazione può togliere."""
    use = [s for s in seqs if len(s['p']) >= k + 6]
    d, w, o = [], [], []
    for s in use:
        p = s['p']
        x = np.array([norm(p[j] - np.median(np.delete(p, j, 0), 0)) for j in range(k, len(p))])
        f = p[k:]; y = norm(f - np.median(f, 0))
        d.append(x.mean()); w.append((x <= STEP).mean()); o.append(y.mean())
    sid = [s['sid'] for s in use]
    z = [norm(s['p'][k:]).mean() for s in use]
    r = dict(n=len(use), loo=boot(d, sid), within=boot(w, sid), oracle=boot(o, sid), zero=boot(z, sid))
    print(f"\n### soffitto ({len(use)} stick lunghi): oggi {fmt(r['zero'],2)}  centro da tutti gli altri rilasci {fmt(r['loo'],2)}"
          f"  oracolo (ottimista) {fmt(r['oracle'],2)}  entro 1 passo al soffitto {fmt(r['within'])}")
    return r


def main():
    mode = sys.argv[1]
    dev = sequences(load('dev'))
    out = {}
    if mode == 'dev':
        for k in (2, K, 6):
            s = [x for x in dev if len(x['p']) >= k + MIN_FUT]
            fo = folds([x['sid'] for x in s]); preds = {}
            for f in range(5):
                fit = fit_all([x for x, j in zip(s, fo) if j != f], k)
                for name, g in fit.items():
                    preds.setdefault(name, [None] * len(s))
                    for i in np.flatnonzero(fo == f): preds[name][i] = g(s[i]['p'][:k])
            out[k] = score(preds, s, k, 'DEV, validazione incrociata')
        for a in ((2, 1.), (3, 1.), (4, 1.), (3, 1.5), (3, .75)):
            policy(dev, a[0], CAP, a[1], 'DEV')
        ceiling(dev, K)
    else:
        test = sequences(open_test('landing'))
        s = [x for x in test if len(x['p']) >= K + MIN_FUT]
        fit = fit_all([x for x in dev if len(x['p']) >= K + MIN_FUT], K)
        out['est'] = score({n: [g(x['p'][:K]) for x in s] for n, g in fit.items()}, s, K, 'TEST FINALE')
        out['policy'] = policy(test, title='TEST')
        out['ceiling'] = ceiling(test, K)
    save(f'landing-{mode}.json', out)


if __name__ == '__main__':
    main()
