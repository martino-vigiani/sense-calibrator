"""Banco per le tracce grezze: stessi dati, stessa divisione per gruppo, quattro modelli.

  trace_bench.py synthetic [n]    tracce sintetiche: prova SOLO che il banco funziona
  trace_bench.py DIR              tracce vere con etichette, lette da trace_format.load_dir

Scrive in SENSE_ML_OUT. I tempi sono su CPU con PyTorch a un thread, non nel browser.
"""
import json, os, pathlib, sys, time
os.environ.setdefault('OMP_NUM_THREADS', '1')  # un thread: il portatile è condiviso
import numpy as np
import torch
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from sklearn.metrics import roc_auc_score
from common import SEED, boot, fmt
from synthetic import many
from trace_format import load_dir
from trace_models import MODELS


def split(T, share=.25):
    g = sorted({t.group for t in T}); r = np.random.default_rng(SEED).permutation(len(g)); test = {g[i] for i in r[:max(1, round(share * len(g)))]}
    return [t for t in T if t.group not in test], [t for t in T if t.group in test]


def timing(m, T):
    """Mediana in ms per UNA traccia, preparazione compresa, un thread."""
    k = torch.get_num_threads(); torch.set_num_threads(1); m.predict(T[:1]); d = []
    for t in (T * 50)[:50]: a = time.perf_counter(); m.predict([t]); d.append(time.perf_counter() - a)
    torch.set_num_threads(k); return float(np.median(d) * 1e3)


def run(tr, te, names=MODELS, title=''):
    y = np.array([t.labels['contact'] for t in te]); S = np.array([t.labels['shift'] for t in te]); g = np.array([t.group for t in te]); out = {}; L = {}; E = {}
    print(f'\n## {title}: {len(tr)} tracce per addestrare, {len(te)} di prova, {len(set(g))} gruppi di prova')
    for n in names:
        a = time.time(); m = MODELS[n]().fit(tr); a = time.time() - a; p, s = m.predict(te); p = p.clip(.001, .999)
        L[n] = -(y * np.log(p) + (1 - y) * np.log(1 - p)); E[n] = np.abs(s - S).mean(1); w = np.abs(S).max(1) > 0
        o = out[n] = dict(logloss=boot(L[n], g), auc=float(roc_auc_score(y, p)), mae=boot(E[n], g), mae_contact=float(E[n][y == 1].mean()), mae_shifted=float(E[n][w].mean()), d_ll=boot(L[n] - L['rule'], g), d_mae=boot(E[n] - E['rule'], g),
                          params=int(m.params), bytes=int(m.size), ms=timing(m, te), fit_s=a)
        print(f"{n:17s} tocco: ll {fmt(o['logloss'])} AUC {o['auc']:.3f} | spostamento MAE {fmt(o['mae'], 2)} LSB (con tocco {o['mae_contact']:.2f}) | {o['params']:,} parametri, {o['bytes'] / 1024:.0f} KiB, {o['ms']:.2f} ms, addestr. {a:.0f} s", flush=True)
    return out


def main():
    src = sys.argv[1]
    if src == 'synthetic':
        n = int(sys.argv[2]) if len(sys.argv) > 2 else 2000; te = many(500, 1); pool = many(n, 2); res = {k: run(pool[:k], te, title='SINTETICO') for k in sorted({max(80, n // 8), n})}
    else:
        T = [t for t in load_dir(src) if {'contact', 'shift'} <= set(t.labels)]; res = run(*split(T), title=src)
    (pathlib.Path(os.environ['SENSE_ML_OUT']) / f"traces-{'synthetic' if src == 'synthetic' else 'real'}.json").write_text(json.dumps(res, indent=1))


if __name__ == '__main__':
    main()
