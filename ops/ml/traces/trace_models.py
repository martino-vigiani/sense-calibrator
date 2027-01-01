"""Regola, tratti + alberi, CNN piccola e CNN da circa un milione di parametri.

Due uscite, sulla finestra intorno a calibBegin:
  contact  probabilità che un pollice tocchi uno stick a sessione aperta
  shift    spostamento delle letture a sessione aperta, 4 assi, in LSB

Tutti i modelli vedono solo `before` e `session`: `after` esiste soltanto dopo
il commit, che non si può annullare, quindi non può servire a decidere.
"""
import numpy as np
import torch
from sklearn.ensemble import HistGradientBoostingClassifier, HistGradientBoostingRegressor
from torch import nn
from trace_format import MOTION, STICKS

HZ, PRE, POST = 250, 3, 5                    # finestra: 3 s prima e 5 s dopo l'avvio
N = HZ * (PRE + POST); C = 4 + 4 + 6 + 3
torch.set_num_threads(1)


def parts(tr):
    ix = {p: np.zeros(0, int) for p in ('before', 'session')}
    for name, a, b in tr.phases:
        if name in ix: ix[name] = np.r_[ix[name], np.arange(a, b)]
    return ix


def sticks(tr): return np.stack([np.asarray(tr.ch[c], float) for c in STICKS], 1)
def motion(tr): return np.stack([np.asarray(tr.ch[c], float) if c in tr.ch else np.zeros(len(tr.t)) for c in MOTION], 1)


def tensor(tr):
    """(C, N) su griglia regolare. I buchi lunghi e le fasi assenti hanno maschera 0."""
    ix = parts(tr); t0 = tr.t[ix['session'][0]]; grid = np.arange(N) / HZ - PRE; t = tr.t - t0; end = ix['session'][-1]
    j = np.searchsorted(t, grid, side='right') - 1; ok = (j >= 0) & (j <= end); j = j.clip(0, end); ok &= np.abs(grid - t[j]) < .05
    S, M = sticks(tr), motion(tr); ref = np.median(S[ix['before']] if len(ix['before']) else S[ix['session']], 0)
    fine = (S[j] - ref).clip(-12, 12) / 4; coarse = (S[j] - 127.5) / 127.5; m = ((M[j] - np.median(M[:end + 1], 0)) / 100).clip(-5, 5)
    out = np.concatenate([fine, coarse, m], 1) * ok[:, None]
    return np.concatenate([out, np.stack([ok, ok & (grid < 0), ok & (grid >= 0)], 1)], 1).T.astype(np.float32)


class Rule:
    """Spostamento = differenza di mediane; tocco = lo stick si muove più di prima. Due soglie."""
    def fit(self, T):
        s = np.array([self.score(t) for t in T]); y = np.array([t.labels['contact'] for t in T]); c = np.quantile(s, np.linspace(.02, .98, 49))
        self.cut = max(c, key=lambda v: ((s > v) == y).mean()); self.p = [np.clip(y[s <= self.cut].mean(), .01, .99), np.clip(y[s > self.cut].mean(), .01, .99)]; return self

    @staticmethod
    def score(tr):
        S, i = sticks(tr), parts(tr)['session']; x = S[i]; k = 50
        b = x[:len(x) // k * k].reshape(-1, k, 4).mean(1); return float(np.ptp(b, 0).max())

    def predict(self, T):
        out = []
        for t in T:
            S, ix = sticks(t), parts(t); out.append(np.median(S[ix['session']], 0) - np.median(S[ix['before']], 0))
        return np.array([self.p[int(self.score(t) > self.cut)] for t in T]), np.array(out)

    params, size = 3, 24


def feats(tr):
    S, M, ix = sticks(tr), motion(tr), parts(tr); f = []; med = {}
    for p in ('before', 'session'):
        x, m = S[ix[p]], M[ix[p]]; med[p] = np.median(x, 0); d = np.abs(x - med[p]); k = 25; b = x[:len(x) // k * k].reshape(-1, k, 4).mean(1)
        f += [*x.std(0), *np.percentile(d, 90, 0), *d.max(0), *np.ptp(b, 0), *b.std(0), *np.abs(np.diff(b, axis=0)).mean(0), *np.diff(x, axis=0).std(0), *m.std(0), *np.diff(m, axis=0).std(0)]
    q = np.array_split(S[ix['session']], 5); f += list(med['session'] - med['before'])
    return np.array(f + [v for z in q for v in np.median(z, 0) - med['before']])


class Trees:
    def fit(self, T):
        X = np.array([feats(t) for t in T]); Y = np.array([t.labels['shift'] for t in T]); k = dict(max_depth=4, learning_rate=.06, max_iter=200, min_samples_leaf=15, random_state=7)
        self.c = HistGradientBoostingClassifier(**k).fit(X, [t.labels['contact'] for t in T]); self.r = [HistGradientBoostingRegressor(**k).fit(X, Y[:, i]) for i in range(4)]
        import pickle
        self.size = len(pickle.dumps([self.c, self.r])); self.params = sum(len(p.nodes) for m in [self.c, *self.r] for it in m._predictors for p in it); return self

    def predict(self, T):
        X = np.array([feats(t) for t in T]); return self.c.predict_proba(X)[:, 1], np.stack([r.predict(X) for r in self.r], 1)


class CNN(nn.Module):
    """Convoluzioni a passo 2-4, poi media e massimo nel tempo per prima e durante."""
    def __init__(self, widths, kernel, drop):
        super().__init__(); layers, d = [], C
        for i, w in enumerate(widths):
            layers += [nn.Conv1d(d, w, kernel, stride=4 if i == 0 else 2, padding=kernel // 2), nn.BatchNorm1d(w), nn.GELU()]; d = w
        self.body = nn.Sequential(*layers); self.head = nn.Sequential(nn.Dropout(drop), nn.Linear(4 * d, 5))

    def forward(self, x):
        h = self.body(x); cut = round(h.shape[2] * PRE / (PRE + POST)); a, b = h[..., :cut], h[..., cut:]
        return self.head(torch.cat([a.mean(2), a.amax(2), b.mean(2), b.amax(2)], 1))


NETS = {'small CNN': dict(widths=(16, 24, 32), kernel=7, drop=.1), 'large CNN': dict(widths=(64, 128, 192, 256, 256), kernel=7, drop=.3)}


class Conv:
    def __init__(self, name, seed=0, epochs=40, patience=6): self.name, self.seed, self.epochs, self.patience = name, seed, epochs, patience

    def fit(self, T):
        torch.manual_seed(self.seed); r = np.random.default_rng(self.seed); X = torch.tensor(np.stack([tensor(t) for t in T])); c = torch.tensor([float(t.labels['contact']) for t in T])
        y = torch.tensor(np.array([t.labels['shift'] for t in T]), dtype=torch.float32) / 4; g = np.array([t.group for t in T]); u = np.unique(g)
        v = np.isin(g, r.choice(u, max(1, len(u) // 7), replace=False)); tr, va = np.flatnonzero(~v), np.flatnonzero(v); net = self.net = CNN(**NETS[self.name])
        self.params = sum(p.numel() for p in net.parameters()); self.size = 4 * sum(x.numel() for x in net.state_dict().values())
        opt = torch.optim.AdamW(net.parameters(), lr=2e-3, weight_decay=.02); loss = lambda o, i: nn.functional.binary_cross_entropy_with_logits(o[:, 0], c[i]) + 2 * nn.functional.huber_loss(o[:, 1:], y[i], delta=.5)
        best, state, wait = 9e9, None, 0
        for _ in range(self.epochs):
            net.train(); o = np.concatenate([r.permutation(tr) for _ in range(-(-960 // len(tr)))])  # almeno 30 passi per giro
            for k in range(0, len(o) - 1, 32): i = o[k:k + 32]; opt.zero_grad(); loss(net(X[i]), i).backward(); opt.step()
            net.eval()
            with torch.no_grad(): e = float(loss(net(X[va]), va))
            if e < best: best, state, wait = e, {k: x.clone() for k, x in net.state_dict().items()}, 0
            else: wait += 1
            if wait >= self.patience: break
        net.load_state_dict(state); net.eval(); return self

    def predict(self, T):
        with torch.no_grad(): o = torch.cat([self.net(torch.tensor(np.stack([tensor(t) for t in T[i:i + 64]]))) for i in range(0, len(T), 64)]).double().numpy()
        return 1 / (1 + np.exp(-o[:, 0])), o[:, 1:] * 4


MODELS = {'rule': Rule, 'features + trees': Trees, 'small CNN': lambda: Conv('small CNN'), 'large CNN': lambda: Conv('large CNN')}
