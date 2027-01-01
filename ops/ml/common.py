"""Dati, divisioni e statistiche comuni. Solo lettura della telemetria.

Divisione: ogni visita (sid) sta tutta da una parte, secondo il primo giorno in
cui è comparsa. DEV = prima di TEST_FROM, usata con validazione incrociata per
sid; TEST = da TEST_FROM in poi, da aprire una volta sola (vedi open_test).
"""
import json, os, pathlib, sys
import numpy as np

TEST_FROM = '2026-12-01'
SEED = 7
OK = 1.25          # "entro un passo", come WITHIN_ONE_STEP_MAX in lattice.js
LSB = 100 / 127.5  # punti percentuali per LSB
STEP = OK / LSB    # lo stesso limite in LSB (~1.59)


def paths():
    ev = os.environ.get('SENSE_EVENTS_V2')
    out = os.environ.get('SENSE_ML_OUT')
    if not ev or not out:
        sys.exit('Servono SENSE_EVENTS_V2 (events-v2.jsonl) e SENSE_ML_OUT (cartella fuori da git).')
    pathlib.Path(out).mkdir(parents=True, exist_ok=True)
    return ev, pathlib.Path(out)


def load(which, test_from=TEST_FROM):
    """which: 'dev' | 'test'. Ritorna {sid: [eventi in ordine di seq]}."""
    ev, _ = paths()
    rows = [json.loads(l) for l in open(ev) if l.strip()]
    first = {}
    for e in rows:
        first[e['sid']] = min(first.get(e['sid'], '9'), e['receivedDay'])
    visits = {}
    for e in rows:
        if (first[e['sid']] >= test_from) == (which == 'test'):
            visits.setdefault(e['sid'], []).append(e)
    for v in visits.values():
        v.sort(key=lambda e: e['seq'])
    return dict(sorted(visits.items()))


def open_test(name, test_from=TEST_FROM):
    """Apre il test finale una volta sola per esperimento: la seconda si rifiuta
    (a meno di SENSE_ML_REOPEN=1, che va dichiarato nel documento)."""
    _, out = paths()
    mark = out / f'test-opened-{name}'
    if mark.exists() and os.environ.get('SENSE_ML_REOPEN') != '1':
        sys.exit(f'Test finale già aperto per {name}: {mark}')
    mark.write_text('aperto\n')
    return load('test', test_from)


def folds(groups, k=5, seed=SEED):
    """Indice di piega per riga: una visita non attraversa mai due pieghe."""
    u = sorted(set(groups))
    p = np.random.default_rng(seed).permutation(len(u))
    m = {s: int(p[i] % k) for i, s in enumerate(u)}
    return np.array([m[g] for g in groups])


def boot(values, groups, n=4000, seed=SEED, stat=np.mean):
    """Media e intervallo al 95% con bootstrap a grappoli (visite)."""
    values = np.asarray(values, float)
    groups = np.asarray(groups)
    idx = [np.flatnonzero(groups == g) for g in np.unique(groups)]
    r = np.random.default_rng(seed)
    if stat is np.mean:  # via veloce: somme per grappolo
        s = np.array([values[i].sum() for i in idx]); c = np.array([len(i) for i in idx])
        d = r.integers(0, len(idx), (n, len(idx)))
        b = s[d].sum(1) / c[d].sum(1)
    else:
        b = [stat(values[np.concatenate([idx[j] for j in r.integers(0, len(idx), len(idx))])]) for _ in range(n)]
    lo, hi = np.percentile(b, [2.5, 97.5])
    return float(stat(values)), float(lo), float(hi)


def fmt(t, d=3):
    return f'{t[0]:.{d}f} [{t[1]:.{d}f}, {t[2]:.{d}f}]'


def save(name, obj):
    _, out = paths()
    (out / name).write_text(json.dumps(obj, indent=1))
