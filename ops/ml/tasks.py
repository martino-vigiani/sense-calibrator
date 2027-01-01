"""Righe (stato prima dell'azione -> esito) per il confronto dei modelli.

Ogni riga usa SOLO ciò che esiste prima dell'azione: gli eventi precedenti della
visita, la scheda, il firmware e la misura a riposo fatta prima del primo
comando. Esclusi apposta:
- `save`: un periodo può chiudersi durante una corsa (disconnessione), quindi
  l'evento può precederla in `seq` pur raccontandone l'esito;
- `landing` con trigger 'left' e `rest` più corti di 30 s, per lo stesso motivo;
- di Guided: step, timeouts, escaped, after, durS; di Quick: passes, after, durS
  e ogni tentativo di verifica della passata da prevedere o successiva;
- `app`: nel nuovo TEST c'è una sola versione, mai vista quasi in DEV.
"""
import numpy as np
from common import OK

BOARDS = ['BDM-010', 'BDM-020', 'BDM-030', 'BDM-040', 'BDM-050', 'BDM-060M', 'BDM-060R', 'BDM-060X']
BAD = 5.       # % : oltre, lo scarto si sente in quasi tutti i giochi
REGRESS = .8   # punti: il margine "peggiore dell'inizio" della pagina
good = lambda e: bool(e['committed'] and e['after'] and max(e['after']) <= OK)
nan = float('nan')


def quick_bad(e):
    """Fallito male: la calibrazione è cambiata e l'esito è ignoto, ≥5% o peggiore di prima."""
    if not e['committed']: return False
    return e['after'] is None or max(e['after']) >= BAD or max(e['after']) > max(e['before']) + REGRESS


def start_feats(e):
    off, ax = e['before'], e['beforeAxes']
    a = np.full(4, nan) if ax is None else np.array(ax, float).ravel() / 2
    return dict(log_worst=np.log(max(off) + .1), log_best=np.log(min(off) + .1), left_worse=float(off[0] >= off[1]), over15=float(max(off) >= 15),
                both_far=float(min(off) >= 15),
                **{f'ax{i}': float(np.sign(v) * np.log1p(abs(v))) for i, v in enumerate(a)}, **{f'abs{i}': float(np.log1p(abs(v))) for i, v in enumerate(a)})


class History:
    """Riassunto degli eventi già chiusi della visita."""
    def __init__(self):
        self.n = dict(quick=0, quick_ok=0, blocked=0, guided=0, guided_ok=0, range=0, flash=0)
        self.last = None; self.fails = 0; self.sig = 0.; self.rest = None; self.land = None; self.unsaved = 0.; self.secs = 0; self.qlast = None

    def push(self, e):
        t = e['type']
        if t == 'rest' and e['durS'] == 30: self.rest = e
        if t == 'landing' and e['trigger'] == 'count': self.land = e
        if t == 'flash':
            self.n['flash'] += 1
            if e['result'] == 'ok': self.unsaved = 0.
        if t == 'range' and e['committed']: self.n['range'] += 1; self.unsaved = 1.
        if t not in ('quick', 'guided'): return
        self.secs += e['durS']
        if e['committed']: self.unsaved = 1.
        if t == 'quick' and e['outcome'] == 'preflight': self.n['blocked'] += 1
        elif t == 'quick': self.n['quick'] += 1; self.n['quick_ok'] += good(e); self.qlast = e
        else: self.n['guided'] += 1; self.n['guided_ok'] += e['outcome'] == 'done'
        ok = good(e) or e['outcome'] == 'already-centered'
        self.fails = 0 if ok else self.fails + 1
        if e.get('afterAxes'):
            (lx, ly), _ = e['afterAxes']
            if lx <= -8 and abs(ly) <= 2: self.sig = 1.
        self.last = e

    def quick_failed(self):
        return bool(self.last and self.last['type'] == 'quick' and self.last['committed'] and not good(self.last))

    def situation(self):
        """Chiave a parole dell'ultimo tentativo, per le tabelle."""
        e = self.last
        if e is None: return 'none'
        if e['type'] == 'quick': return 'blocked' if e['outcome'] == 'preflight' else 'quick ok' if good(e) or e['outcome'] == 'already-centered' else 'quick failed'
        return 'guided done' if e['outcome'] == 'done' else 'guided not done'

    def feats(self):
        e = self.last; f = {f'n_{k}': float(np.log1p(v)) for k, v in self.n.items()}
        f.update({f'last_{k.replace(" ", "_")}': float(self.situation() == k) for k in ('blocked', 'quick ok', 'quick failed', 'guided done', 'guided not done')})
        la = e['after'] if e and e['after'] else None
        f.update(last_after=np.log1p(max(la)) if la else 0., last_open=float(bool(e and e['needsPowerCycle'])), fails=float(min(self.fails, 6)),
                 last_dur=np.log1p(e['durS']) if e else 0., secs=np.log1p(self.secs), sig=self.sig, unsaved=self.unsaved,
                 last_passes=float(len(self.qlast['passes'])) if self.qlast else 0.)
        s = self.rest['sticks'] if self.rest else None
        f.update(has_rest=float(s is not None), rest_off=np.log1p(max(x['off'] for x in s)) if s else 0., rest_p95=np.log1p(max(x['p95'] for x in s)) if s else 0.,
                 rest_max=np.log1p(max(x['max'] for x in s)) if s else 0., rest_ex=np.log1p(max(x['ex'][1] for x in s)) if s else 0.)
        sp = [x['spread'][0] for x in self.land['sticks'] if x['spread']] if self.land else []
        f.update(has_land=float(bool(sp)), land_spread=np.log1p(max(sp)) if sp else 0.)
        return f


def device_feats(e):
    fw = e['fw'] or 0
    return dict({b: float(e['board'] == b) for b in BOARDS}, fw_latest=float(fw == 17825834))


def noise_feats(v, attempts=None):
    """Rumore della misura iniziale e, per la passata successiva, delle verifiche già fatte."""
    bn = v and v['baselineNoise']
    f = dict(base_noise=np.log1p(max(bn)) if bn else nan, base_raw=np.log1p(v['baselineRawNoise']) if v and v['baselineRawNoise'] is not None else nan)
    if attempts is not None:
        a = attempts[-1] if attempts else None
        f.update(ver_noise=np.log1p(max(a['noise'])) if a and a['noise'] else nan, ver_stable=a['stableFraction'] if a and a['stableFraction'] is not None else nan)
    return f


BINS = [2.5, 5, 10, 15]
band = lambda off: int(np.searchsorted(BINS, off, side='right'))


def build(visits):
    """{compito: [righe]}. key = celle della tabella di riferimento, dalla più larga alla più fine."""
    out = {k: [] for k in TASKS}
    for sid, v in visits.items():
        h = History()
        for e in v:
            if e['type'] in ('quick', 'guided'):
                base = dict(sid=sid, board=e['board'], seq=e['seq'])
                hist = {**device_feats(e), **h.feats()}
                if e['type'] == 'quick' and e['start'] == 'normal':
                    out['blocked'].append(dict(base, y=float(e['outcome'] == 'preflight'), x=hist, key=(h.situation(),)))
                    if e['before'] and max(e['before']) > OK and e['outcome'] not in ('preflight', 'already-centered'):
                        b = max(e['before']); x = {**hist, **start_feats(e), **noise_feats(e.get('verification'))}
                        key = (band(b), h.quick_failed())
                        out['quick_ok'].append(dict(base, y=float(good(e)), x=x, key=key))
                        out['quick_bad'].append(dict(base, y=float(quick_bad(e)), x=x, key=key))
                if e['type'] == 'guided' and e['before']:
                    out['guided_done'].append(dict(base, y=float(e['outcome'] == 'done'), x={**hist, **start_feats(e)},
                                                   key=(max(e['before']) >= 15, h.situation())))
                if e['type'] == 'quick' and e['before']:
                    P, A, V = e['passes'], e['passAxes'], e.get('verification')
                    for k in range(len(P) - 1):
                        # Da una passata già entro un passo la pagina di oggi si ferma: fuori.
                        if P[k] is None or P[k + 1] is None or A[k] is None or P[k] <= OK: continue
                        prev = P[k - 1] if k and P[k - 1] is not None else max(e['before'])
                        now = dict(before=[float(np.hypot(*s)) / 2 * 100 / 127.5 for s in A[k]], beforeAxes=A[k])
                        x = {**hist, **start_feats(now), **noise_feats(V, [a for a in V['attempts'] if a['pass'] <= k + 1] if V else []),
                             'pass': float(k + 1), 'gain': float(np.log((P[k] + .1) / (prev + .1))), 'log_start': float(np.log(max(e['before']) + .1))}
                        out['next_pass'].append(dict(base, y=float(P[k + 1] <= OK), x=x, key=(band(P[k]), P[k] > .7 * prev)))
            h.push(e)
    return out


# evento = l'esito da segnalare in anticipo, per l'effetto pratico; soglie fissate prima del TEST
TASKS = {
    'quick_ok': dict(title='Quick ends within one step', alarm=0, at=.5),
    'quick_bad': dict(title='Quick fails badly', alarm=1, at=.2),
    'guided_done': dict(title='Guided is completed', alarm=0, at=.5),
    'next_pass': dict(title='The next Quick pass lands within one step', alarm=0, at=.3),
    'blocked': dict(title='Quick is blocked before it starts', alarm=1, at=.5),
}


def matrix(rows, names=None):
    names = names or list(rows[0]['x'])
    return np.array([[r['x'][n] for n in names] for r in rows], float), np.array([r['y'] for r in rows]), np.array([r['sid'] for r in rows]), names
