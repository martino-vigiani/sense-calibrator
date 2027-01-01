"""Reti dense per tabelle piccole, da circa mille a un milione di parametri.

Ogni rete ha standardizzazione, dropout, decadimento dei pesi (AdamW) e arresto
anticipato su visite tenute fuori dall'addestramento (mai righe della stessa
visita da due parti). Solo CPU, pochi thread: gira su un portatile senza ventole.
"""
import numpy as np
import torch
from torch import nn

torch.set_num_threads(1)
LAYERS = {1_000: 1, 10_000: 2, 100_000: 3, 1_000_000: 3}  # taglia nominale -> strati nascosti
REGS = [(0., 1e-2), (.3, 1e-1), (.5, 1.)]  # (dropout, decadimento dei pesi)


def count(d, w, n):
    return (d + 1) * w + (n - 1) * (w + 1) * w + w + 1


def width(d, size):
    """Larghezza degli strati che dà il numero di parametri più vicino a size."""
    return min(range(2, 2000), key=lambda w: abs(count(d, w, LAYERS[size]) - size))


def mlp(d, size, drop):
    w, n = width(d, size), LAYERS[size]
    layers = [nn.Dropout(min(drop, .1))]
    for i in range(n):
        layers += [nn.Linear(d if i == 0 else w, w), nn.GELU(), nn.Dropout(drop)]
    return nn.Sequential(*layers, nn.Linear(w, 1))


class Net:
    """Media delle probabilità di `seeds` reti; members tiene quelle singole."""
    def __init__(self, size, reg, seeds=(0,), epochs=200, patience=15, batch=128):
        self.size, self.reg, self.seeds, self.epochs, self.patience, self.batch = size, reg, seeds, epochs, patience, batch

    def _prep(self, X):
        return torch.tensor(np.clip((np.where(np.isnan(X), self.med, X) - self.mu) / self.sd, -6, 6), dtype=torch.float32)

    def fit(self, X, y, g):
        self.med = np.nan_to_num(np.nanmedian(X, 0)); Z = np.where(np.isnan(X), self.med, X)
        self.mu, self.sd = Z.mean(0), Z.std(0); self.sd[self.sd < 1e-6] = 1
        Z, t = self._prep(X), torch.tensor(y, dtype=torch.float32); g = np.asarray(g)
        loss = nn.BCEWithLogitsLoss(); self.nets, self.stops = [], []
        for s in self.seeds:
            torch.manual_seed(100 + s); r = np.random.default_rng(100 + s)
            u = np.unique(g); val = np.isin(g, r.choice(u, max(1, round(.15 * len(u))), replace=False))
            if len(set(y[val])) < 2 or len(set(y[~val])) < 2: val = r.random(len(y)) < .15
            tr = np.flatnonzero(~val); val = np.flatnonzero(val)
            net = mlp(X.shape[1], self.size, self.reg[0])
            p0 = float(np.clip(y[tr].mean(), .01, .99))
            with torch.no_grad(): net[-1].bias.fill_(np.log(p0 / (1 - p0))); net[-1].weight.mul_(.1)
            opt = torch.optim.AdamW(net.parameters(), lr={1_000: 2e-3, 10_000: 1e-3, 100_000: 5e-4, 1_000_000: 2e-4}[self.size], weight_decay=self.reg[1])
            best, state, wait, stop = 9e9, None, 0, 0
            for ep in range(self.epochs):
                net.train(); order = r.permutation(tr)
                for i in range(0, len(order), self.batch):
                    b = order[i:i + self.batch]; opt.zero_grad(); loss(net(Z[b])[:, 0], t[b]).backward(); opt.step()
                net.eval()
                with torch.no_grad(): v = float(loss(net(Z[val])[:, 0], t[val]))
                if v < best - 1e-4: best, state, wait, stop = v, {k: x.clone() for k, x in net.state_dict().items()}, 0, ep + 1
                else: wait += 1
                if wait >= self.patience: break
            net.load_state_dict(state); net.eval(); self.nets.append(net); self.stops.append(stop)
        return self

    def members(self, X):
        Z = self._prep(X)
        with torch.no_grad(): return np.array([torch.sigmoid(n(Z)[:, 0]).double().numpy() for n in self.nets])

    def predict(self, X):
        return self.members(X).mean(0)
